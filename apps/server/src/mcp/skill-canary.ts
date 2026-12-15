import type { ServerDeps } from "../deps.js";
import type { SkillCatalog } from "../skills/catalog.js";
import type { PolicyCluster } from "./policy/k8s.js";
import { sortsBeforeHelper } from "./policy/versions.js";
import { canaryToken, MCP_TOOLS_URL } from "./tokens.js";

export type CanaryIndex = "ours" | "other" | "missing" | "unreachable";
export type SkillCanaryState = {
  checkedAt: string;
  index: CanaryIndex;
  /** Null when the backend list could not be read. */
  sortsBeforeHelper: string[] | null;
  detail?: string;
};

type Read =
  | { kind: "index"; skills: unknown[] }
  | { kind: "not_found" }
  | { kind: "error"; detail: string };

const EVERY_MS = 5 * 60_000;
// At boot the catalog is still loading and a rolling update still routes to the old pod, so a first check then reads a false fault.
const FIRST_MS = 60_000;
const TIMEOUT_MS = 10_000;
// Mint for the hour a minute ago, so a replica whose clock runs behind ours still accepts it at the turn of the hour.
const SKEW_MS = 60_000;

async function payloadOf(res: Response): Promise<unknown> {
  const raw = await res.text();
  if (!/^data:/m.test(raw)) return raw.trim() === "" ? null : JSON.parse(raw);
  const frames = raw
    .split(/\r?\n\r?\n/)
    .map((f) =>
      f
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n"),
    )
    .filter((d) => d !== "")
    .map((d) => JSON.parse(d) as unknown);
  return frames.find((f) => f !== null && typeof f === "object" && "id" in f);
}

/** Reads `skill://index.json` through vMCP as the desktop does: initialize, initialized, resources/read. */
export async function readSkillIndex(
  url: string,
  bearer: string,
  fetchImpl: typeof fetch,
): Promise<Read> {
  const base: Record<string, string> = {
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${bearer}`,
    "content-type": "application/json",
  };
  const post = (headers: Record<string, string>, body: unknown) =>
    fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  try {
    const init = await post(base, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        capabilities: {},
        clientInfo: { name: "open-cowork-skill-canary", version: "1" },
        protocolVersion: "2025-06-18",
      },
    });
    if (init.status !== 200) {
      await init.body?.cancel();
      return { kind: "error", detail: `initialize_http_${init.status}` };
    }
    await payloadOf(init);
    const session = init.headers.get("mcp-session-id");
    const version = init.headers.get("mcp-protocol-version");
    const headers = {
      ...base,
      ...(session ? { "mcp-session-id": session } : {}),
      ...(version ? { "mcp-protocol-version": version } : {}),
    };
    try {
      const notice = await post(headers, {
        jsonrpc: "2.0",
        method: "notifications/initialized",
      });
      await notice.body?.cancel();
      const read = await post(headers, {
        jsonrpc: "2.0",
        id: 2,
        method: "resources/read",
        params: {
          uri: "skill://index.json",
          _meta: { "io.openwork/skills": { known: {} } },
        },
      });
      if (read.status !== 200) {
        await read.body?.cancel();
        return { kind: "error", detail: `read_http_${read.status}` };
      }
      const reply = (await payloadOf(read)) as {
        result?: { contents?: { text?: unknown }[] };
        error?: { message?: unknown };
      } | null;
      // vMCP answers -32602 "Resource not found" when no backend lists the URI; the helper, -32002.
      if (/not found/i.test(String(reply?.error?.message ?? "")))
        return { kind: "not_found" };
      if (reply?.error !== undefined)
        return { kind: "error", detail: "read_error" };
      const text = reply?.result?.contents?.[0]?.text;
      if (typeof text !== "string")
        return { kind: "error", detail: "index_not_text" };
      const skills = (JSON.parse(text) as { skills?: unknown } | null)?.skills;
      return Array.isArray(skills)
        ? { kind: "index", skills }
        : { kind: "error", detail: "index_not_skills" };
    } finally {
      if (session) {
        await fetchImpl(url, {
          method: "DELETE",
          headers,
          signal: AbortSignal.timeout(TIMEOUT_MS),
        })
          .then((r) => r.body?.cancel())
          .catch(() => {});
      }
    }
  } catch (e) {
    return {
      kind: "error",
      detail: e instanceof SyntaxError ? "not_json" : "network",
    };
  }
}

/** Ours when each of our names appears once with our digest and each entry names our plugin; not-found is ours only for an empty catalog. */
export function judgeIndex(
  ours: SkillCatalog,
  read: Read,
): { index: CanaryIndex; detail?: string } {
  if (read.kind === "error")
    return { index: "unreachable", detail: read.detail };
  if (read.kind === "not_found")
    return ours.skills.length === 0 ? { index: "ours" } : { index: "missing" };
  const want = new Map(ours.skills.map((s) => [s.name, s.digest]));
  const names = read.skills.map((e) => (e as { name?: unknown })?.name);
  const same =
    read.skills.length === want.size &&
    new Set(names).size === names.length &&
    read.skills.every((e) => {
      const s = e as { name?: unknown; digest?: unknown; pluginName?: unknown };
      return (
        typeof s?.name === "string" &&
        want.get(s.name) === s.digest &&
        s.pluginName === ours.pluginName
      );
    });
  return same
    ? { index: "ours" }
    : {
        index: "other",
        detail: `${read.skills.length} skills read, ${want.size} ours`,
      };
}

const isBad = (s: SkillCanaryState) =>
  s.index !== "ours" ||
  s.sortsBeforeHelper === null ||
  s.sortsBeforeHelper.length > 0;
const signature = (s: SkillCanaryState) =>
  `index=${s.index} sorts_before_helper=${s.sortsBeforeHelper?.join(",") ?? "unread"}${s.detail ? ` detail=${s.detail}` : ""}`;

type CanaryDeps = Pick<
  ServerDeps,
  "config" | "log" | "now" | "fetch" | "policyCluster" | "skills"
>;

export type SkillCanary = {
  state(): SkillCanaryState | null;
  check(): Promise<SkillCanaryState>;
  /** Checks a minute after the start and every `intervalMs`; returns the stop. */
  start(intervalMs?: number): () => void;
};

/**
 * Reads the catalog through vMCP as the canary principal, which no user owns
 * and the compiled policy limits to that one read. Undefined when MCP or the
 * policy cluster is off.
 */
export function skillCanary(deps: CanaryDeps): SkillCanary | undefined {
  const { policyCluster: cluster, skills } = deps;
  if (deps.config.mcp === undefined || !cluster || !skills) return undefined;
  return canaryOn(deps, cluster, skills);
}

function canaryOn(
  deps: CanaryDeps,
  cluster: PolicyCluster,
  skills: { current(): SkillCatalog },
): SkillCanary {
  const url = MCP_TOOLS_URL(deps.config.publicUrl);
  let last: SkillCanaryState | null = null;

  async function check(): Promise<SkillCanaryState> {
    const now = deps.now();
    const bearer = canaryToken(deps.config.keyring, now - SKEW_MS);
    const [judged, sorted] = await Promise.all([
      readSkillIndex(url, bearer, deps.fetch ?? fetch).then((read) =>
        judgeIndex(skills.current(), read),
      ),
      cluster.listBackends().then(
        (all) =>
          all
            .map((b) => b.id)
            .filter(sortsBeforeHelper)
            .sort(),
        () => null,
      ),
    ]);
    const next: SkillCanaryState = {
      checkedAt: new Date(now).toISOString(),
      ...judged,
      sortsBeforeHelper: sorted,
    };
    if (isBad(next) && (last === null || signature(last) !== signature(next)))
      deps.log(`warn: skill_canary ${signature(next)}`);
    else if (!isBad(next) && last !== null && isBad(last))
      deps.log("skill_canary recovered: members get the org skill catalog");
    last = next;
    return next;
  }

  return {
    state: () => last,
    check,
    start(intervalMs = EVERY_MS) {
      const run = () =>
        check().catch((e: unknown) =>
          deps.log(
            `warn: skill_canary ${e instanceof Error ? e.name : "error"}`,
          ),
        );
      const first = setTimeout(() => void run(), FIRST_MS);
      const timer = setInterval(() => void run(), intervalMs);
      first.unref();
      timer.unref();
      return () => {
        clearTimeout(first);
        clearInterval(timer);
      };
    },
  };
}
