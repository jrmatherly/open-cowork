import type { ServerDeps } from "../deps.js";
import { accessOf } from "../identity/access.js";
import type { SkillCatalog } from "../skills/catalog.js";
import type { PolicyCluster } from "./policy/k8s.js";
import { sortsBeforeHelper } from "./policy/versions.js";
import { MCP_TOOLS_URL, mintMcpToken } from "./tokens.js";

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
  | { kind: "error"; detail: string; status?: number };

const EVERY_MS = 5 * 60_000;
const TIMEOUT_MS = 10_000;
/** Re-mint this long before the cached token expires. */
const REMINT_MS = 60 * 60_000;
/** One `subject_ref` for every canary token, so a new one bounds only older canary tokens. */
const SUBJECT = "skill-canary";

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
      return {
        kind: "error",
        detail: `initialize_http_${init.status}`,
        status: init.status,
      };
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

/** Ours when every name and digest match ours and each entry names our plugin; not-found is ours only for an empty catalog. */
export function judgeIndex(
  ours: SkillCatalog,
  read: Read,
): { index: CanaryIndex; detail?: string } {
  if (read.kind === "error")
    return { index: "unreachable", detail: read.detail };
  if (read.kind === "not_found")
    return ours.skills.length === 0 ? { index: "ours" } : { index: "missing" };
  const want = new Map(ours.skills.map((s) => [s.name, s.digest]));
  const same =
    read.skills.length === want.size &&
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
  "config" | "db" | "log" | "now" | "fetch" | "policyCluster" | "skills"
>;

export type SkillCanary = {
  state(): SkillCanaryState | null;
  check(): Promise<SkillCanaryState>;
  /** Checks now and every `intervalMs`; returns the stop. */
  start(intervalMs?: number): () => void;
};

/**
 * Reads the catalog through vMCP as a current admin, with a desktop token, so
 * it sees what the desktop sees. Undefined when MCP or the policy cluster is off.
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
  let token: { token: string; userId: string; expiresAt: number } | undefined;
  let last: SkillCanaryState | null = null;

  /** The first admin by id who is still a member. */
  async function reader(): Promise<string | null> {
    const ids = await deps.db.kysely
      .selectFrom("app.user_groups")
      .select("user_id")
      .where("group_name", "=", deps.config.pocketId.adminsGroup)
      .orderBy("user_id")
      .execute();
    for (const { user_id } of ids) {
      const a = await accessOf(deps.db, deps.config, user_id);
      if (a?.isAdmin) return user_id;
    }
    return null;
  }

  async function bearer(now: number): Promise<string | null> {
    if (token !== undefined && token.expiresAt - now > REMINT_MS)
      return token.token;
    const userId = await reader();
    if (userId === null) return null;
    const m = await mintMcpToken(deps.db, {
      userId,
      clientKind: "desktop",
      subjectRef: SUBJECT,
      scopes: ["mcp:read"],
      now: new Date(now),
    });
    token = { token: m.token, userId, expiresAt: m.expiresAt.getTime() };
    return m.token;
  }

  async function check(): Promise<SkillCanaryState> {
    const now = deps.now();
    const [judged, sorted] = await Promise.all([
      (async () => {
        let read: Read = { kind: "error", detail: "no_admin" };
        // A second try with a fresh token when the cached one was revoked.
        for (let i = 0; i < 2; i++) {
          const b = await bearer(now);
          if (b === null) break;
          read = await readSkillIndex(url, b, deps.fetch ?? fetch);
          if (read.kind !== "error" || read.status !== 401) break;
          token = undefined;
        }
        return judgeIndex(skills.current(), read);
      })(),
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
      void run();
      const timer = setInterval(() => void run(), intervalMs);
      timer.unref();
      return () => clearInterval(timer);
    },
  };
}
