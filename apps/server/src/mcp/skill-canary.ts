import type { ServerDeps } from "../deps.js";
import type { SkillCatalog } from "../skills/catalog.js";
import { agentIndex } from "./helper-rpc.js";
import type { PolicyCluster } from "./policy/k8s.js";
import { sortsBeforeHelper } from "./policy/versions.js";
import { inSession, type Rpc } from "./session.js";
import { ABSENT_SKILL_URI, canaryToken, MCP_TOOLS_URL } from "./tokens.js";

export type CanaryIndex = "ours" | "other" | "missing" | "unreachable";
/** What reading `ABSENT_SKILL_URI` got: not found, contents, or anything else (a deny, an error). */
export type CanaryAbsent = "missing" | "served" | "unknown";
export type SkillCanaryState = {
  checkedAt: string;
  index: CanaryIndex;
  absent: CanaryAbsent;
  /** The same verdict on `agent://index.json`. */
  agents: CanaryIndex;
  agentsDetail?: string;
  /** Null when the backend list could not be read. */
  sortsBeforeHelper: string[] | null;
  detail?: string;
};

type Unread = { kind: "not_found" } | { kind: "error"; detail: string };
type TextRead = { kind: "text"; text: string } | Unread;
type IndexRead = { kind: "index"; skills: unknown[] } | Unread;
type Read = IndexRead & { absent: CanaryAbsent; agents: TextRead };
type Reply = {
  result?: { contents?: { text?: unknown }[] };
  error?: { message?: unknown };
} | null;

// vMCP answers -32602 "Resource not found" when no backend offers this caller the URI (the canary's forbid hides templates from it); the helper, -32002.
const notFound = (r: Reply) =>
  /not found/i.test(String(r?.error?.message ?? ""));

const thrown = (e: unknown) =>
  e instanceof SyntaxError ? "not_json" : "network";

function textOf(reply: Reply | number): TextRead {
  if (typeof reply === "number")
    return { kind: "error", detail: `read_http_${reply}` };
  if (notFound(reply)) return { kind: "not_found" };
  if (reply?.error !== undefined)
    return { kind: "error", detail: "read_error" };
  const text = reply?.result?.contents?.[0]?.text;
  return typeof text === "string"
    ? { kind: "text", text }
    : { kind: "error", detail: "index_not_text" };
}

function skillsOf(read: TextRead): IndexRead {
  if (read.kind !== "text") return read;
  let body: { skills?: unknown } | null;
  try {
    body = JSON.parse(read.text);
  } catch {
    return { kind: "error", detail: "not_json" };
  }
  return Array.isArray(body?.skills)
    ? { kind: "index", skills: body.skills }
    : { kind: "error", detail: "index_not_skills" };
}

const EVERY_MS = 5 * 60_000;
// At boot the catalog is still loading and a rolling update still routes to the old pod, so a first check then reads a false fault.
const FIRST_MS = 60_000;
// Mint for the hour a minute ago, so a replica whose clock runs behind ours still accepts it at the turn of the hour.
const SKEW_MS = 60_000;

/** Reads `skill://index.json`, `ABSENT_SKILL_URI` and `agent://index.json` through vMCP as the desktop does: initialize, initialized, resources/read. */
export async function readSkillIndex(
  url: string,
  bearer: string,
  fetchImpl: typeof fetch,
): Promise<Read> {
  const readAll = async (rpc: Rpc): Promise<Read> => {
    const readUri = (id: number, uri: string, extra = {}) =>
      rpc(id, "resources/read", { uri, ...extra }) as Promise<Reply | number>;
    const sync = { _meta: { "io.openwork/skills": { known: {} } } };
    const index = skillsOf(
      textOf(await readUri(2, "skill://index.json", sync)),
    );
    const other = await readUri(3, ABSENT_SKILL_URI, sync).catch(() => null);
    const absent =
      typeof other === "number" || other === null
        ? "unknown"
        : notFound(other)
          ? "missing"
          : Array.isArray(other?.result?.contents)
            ? "served"
            : "unknown";
    const agents = await readUri(4, "agent://index.json").then(
      textOf,
      (e: unknown): TextRead => ({ kind: "error", detail: thrown(e) }),
    );
    return { ...index, absent, agents };
  };
  const failed = (detail: string): Read => ({
    kind: "error",
    detail,
    absent: "unknown",
    agents: { kind: "error", detail },
  });
  try {
    const read = await inSession(
      url,
      bearer,
      fetchImpl,
      "open-cowork-skill-canary",
      readAll,
    );
    return typeof read === "string" ? failed(read) : read;
  } catch (e) {
    return failed(thrown(e));
  }
}

/** Ours when each of our names appears once with our digest and each entry names our plugin; not-found is ours only for an empty catalog. */
export function judgeIndex(
  ours: SkillCatalog,
  read: Read,
): { index: CanaryIndex; absent: CanaryAbsent; detail?: string } {
  const { absent } = read;
  if (read.kind === "error")
    return { index: "unreachable", absent, detail: read.detail };
  if (read.kind === "not_found")
    return { index: ours.skills.length === 0 ? "ours" : "missing", absent };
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
    ? { index: "ours", absent }
    : {
        index: "other",
        absent,
        detail: `${read.skills.length} skills read, ${want.size} ours`,
      };
}

/** Ours when the served text is exactly what our helper serves; not-found is ours only when we have no agents. */
export function judgeAgents(
  ours: SkillCatalog,
  read: TextRead,
): { agents: CanaryIndex; agentsDetail?: string } {
  if (read.kind === "error")
    return { agents: "unreachable", agentsDetail: read.detail };
  if (read.kind === "not_found")
    return { agents: ours.agents.length === 0 ? "ours" : "missing" };
  if (read.text === agentIndex(ours)) return { agents: "ours" };
  let count: unknown;
  try {
    count = JSON.parse(read.text)?.agents?.length;
  } catch {}
  return {
    agents: "other",
    agentsDetail: `${typeof count === "number" ? count : "no"} agents read, ${ours.agents.length} ours`,
  };
}

const isBad = (s: SkillCanaryState) =>
  s.index !== "ours" ||
  s.absent === "served" ||
  s.agents !== "ours" ||
  s.sortsBeforeHelper === null ||
  s.sortsBeforeHelper.length > 0;
const signature = (s: SkillCanaryState) =>
  `index=${s.index} sorts_before_helper=${s.sortsBeforeHelper?.join(",") ?? "unread"}${s.absent === "served" ? " absent=served" : ""}${s.agents === "ours" ? "" : ` agents=${s.agents}`}${s.agentsDetail ? ` agents_detail=${s.agentsDetail}` : ""}${s.detail ? ` detail=${s.detail}` : ""}`;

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
 * and the compiled policy limits to those reads. Undefined when MCP or the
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
      readSkillIndex(url, bearer, deps.fetch ?? fetch).then((read) => ({
        ...judgeIndex(skills.current(), read),
        ...judgeAgents(skills.current(), read.agents),
      })),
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
      deps.log(
        "skill_canary recovered: members get the org skill catalog and agents",
      );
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
