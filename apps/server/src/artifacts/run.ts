import { getValidPublished } from "@open-cowork/core";
import { z } from "zod";
import type { ServerDeps } from "../deps.js";
import { slidingWindow } from "../http/rate-limit.js";
import {
  artifactForbidIsLive,
  grantableBackends,
} from "../mcp/policy/versions.js";
import { parsePayload } from "../mcp/session.js";
import { MCP_TOOLS_URL, mintMcpToken } from "../mcp/tokens.js";
import { cappedBytes, EngineError } from "../remote-sessions/engine.js";
import {
  type ArtifactQuery,
  backendOf,
  callProblem,
  withDates,
} from "./query.js";

export type LiveResult = { tool: string } & (
  | { ok: true; data: unknown }
  | { ok: false; error: string }
);
export type LiveRun = { results: LiveResult[] } | { notice: string };

type Row = { id: string; revision_id: string; query: ArtifactQuery };
type Runner = (viewerId: string, row: Row) => Promise<LiveRun>;

const MCP_VERSION = "2026-07-28";
// The desktop gives up on a saved app after 12 seconds.
const RUN_MS = 9_000;
// The whole run, so a stuck database is not a page that never answers.
const GIVE_UP_MS = 10_000;
const KEEP_MS = 60_000;
const TOKEN_TTL_MS = 15_000;
const RUNS_AT_ONCE = 8;
const RUNS_PER_MINUTE = 60;
const RESULT_MAX_BYTES = 256 * 1024;
// vMCP sends a result twice, as text and as structure.
const ANSWER_MAX_BYTES = 1024 * 1024;
const KEPT_MAX_BYTES = 16 * 1024 * 1024;

const NOT_READY =
  "Live artifacts are not ready yet. An administrator must publish the tool policy first.";
const TOO_MANY =
  "You opened too many live artifacts in the last minute. Wait a minute, then open this one again.";
const BUSY =
  "Too many live artifacts are loading at once. Open this one again in a moment.";
const BROKEN =
  "This live artifact could not load now. Open it again in a moment.";

const Reply = z.object({
  result: z.object({
    isError: z.boolean().optional(),
    structuredContent: z.unknown().optional(),
    content: z
      .array(z.object({ type: z.string(), text: z.string().optional() }))
      .default([]),
  }),
});

let warnedVersion: number | undefined;

/** Checks a tool against what is synced and published now; the publish and every run ask it. */
export async function toolRules(
  deps: Pick<ServerDeps, "db" | "config" | "log">,
): Promise<{
  backends: ReadonlySet<string>;
  problem: (tool: string) => string | null;
}> {
  const [backends, published] = await Promise.all([
    grantableBackends(deps.db),
    getValidPublished(deps.db, deps.config.org.id, {
      origin: deps.config.publicUrl,
    }),
  ]);
  // A published config that no longer validates has rules we can't read, so every tool counts as asked about.
  if (published?.config === null && warnedVersion !== published.version) {
    warnedVersion = published.version;
    deps.log(`org_config_invalid version=${published.version}`);
  }
  const config =
    published === null ? null : (published.config ?? { permission: "ask" });
  return { backends, problem: (tool) => callProblem(tool, backends, config) };
}

function dataOf(result: z.infer<typeof Reply>["result"]): unknown {
  if (result.structuredContent != null) return result.structuredContent;
  const text = result.content.find((c) => c.type === "text")?.text;
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** At most `RUNS_AT_ONCE` holders; `take` answers false when `signal` ends the wait. */
function turns() {
  let taken = 0;
  const waiting = new Set<() => void>();
  return {
    take(signal: AbortSignal): Promise<boolean> {
      if (taken < RUNS_AT_ONCE) {
        taken += 1;
        return Promise.resolve(true);
      }
      if (signal.aborted) return Promise.resolve(false);
      return new Promise((resolve) => {
        const quit = () => {
          waiting.delete(go);
          resolve(false);
        };
        const go = () => {
          waiting.delete(go);
          signal.removeEventListener("abort", quit);
          resolve(true);
        };
        waiting.add(go);
        signal.addEventListener("abort", quit, { once: true });
      });
    },
    /** Passes the turn to the longest waiter, if any. */
    give() {
      const [next] = waiting;
      if (next === undefined) taken -= 1;
      else next();
    },
  };
}

function makeRunner(deps: ServerDeps): Runner {
  const limit = slidingWindow(deps.now, RUNS_PER_MINUTE, 60_000);
  const { take, give } = turns();
  const going = new Map<string, Promise<LiveRun>>();
  // Bytes, not objects: small values cost far more heap than their JSON.
  const kept = new Map<string, { at: number; json: Buffer }>();

  function keep(key: string, at: number, run: LiveRun): void {
    const json = Buffer.from(JSON.stringify(run));
    let total = json.byteLength;
    for (const k of kept.values()) total += k.json.byteLength;
    // Oldest first, so the expired go before any other.
    for (const [k, v] of kept) {
      if (deps.now() - v.at < KEEP_MS && total <= KEPT_MAX_BYTES) break;
      kept.delete(k);
      total -= v.json.byteLength;
    }
    const entry = { at, json };
    kept.set(key, entry);
    // They are the viewer's, so they don't outlast their minute in memory.
    setTimeout(() => {
      if (kept.get(key) === entry) kept.delete(key);
    }, KEEP_MS).unref();
  }

  /** The sentence for a 403: a service the viewer has not connected has no tools for them. */
  async function refusal(
    viewerId: string,
    tool: string,
    backend: string | undefined,
  ): Promise<string> {
    const provider =
      backend === undefined
        ? undefined
        : await deps.db.kysely
            .selectFrom("app.upstream_providers as p")
            .select("p.display_name")
            .where("p.enabled", "=", true)
            .where((eb) =>
              eb(eb.val(backend), "=", eb.fn.any("p.vmcp_backends")),
            )
            .where(({ not, exists, selectFrom }) =>
              not(
                exists(
                  selectFrom("app.upstream_connections as c")
                    .select("c.id")
                    .whereRef("c.provider", "=", "p.id")
                    .where("c.user_id", "=", viewerId)
                    .where("c.status", "=", "connected"),
                ),
              ),
            )
            .executeTakeFirst();
    return provider === undefined
      ? `${tool} is not available here. It may not be marked read-only, or your organization has not granted it, or its service is not answering.`
      : `Connect ${provider.display_name} on ${new URL("/connections", deps.config.publicUrl).href} to see this.`;
  }

  /** One `tools/call` without a session, so nothing is opened, shared or closed. */
  async function call(
    viewerId: string,
    token: string,
    { tool, arguments: args }: ArtifactQuery["calls"][number],
    backend: string | undefined,
    signal: AbortSignal,
    why: string[],
  ): Promise<LiveResult> {
    const failed = (reason: string, error: string): LiveResult => {
      why.push(reason);
      return { tool, ok: false, error };
    };
    const tooBig = `${tool} returned more than ${RESULT_MAX_BYTES / 1024} KiB.`;
    try {
      const res = await (deps.fetch ?? fetch)(
        MCP_TOOLS_URL(deps.config.publicUrl),
        {
          method: "POST",
          signal,
          headers: {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            "mcp-protocol-version": MCP_VERSION,
            "mcp-method": "tools/call",
            "mcp-name": tool,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: tool,
              arguments: args,
              _meta: {
                "io.modelcontextprotocol/protocolVersion": MCP_VERSION,
                "io.modelcontextprotocol/clientInfo": {
                  name: "open-cowork-live-artifact",
                  version: "1",
                },
                "io.modelcontextprotocol/clientCapabilities": {},
              },
            },
          }),
        },
      );
      if (res.status !== 200) {
        await res.body?.cancel();
        return res.status === 403
          ? failed("refused", await refusal(viewerId, tool, backend))
          : failed(`http_${res.status}`, `${tool} could not be read.`);
      }
      const body = await cappedBytes(res, ANSWER_MAX_BYTES);
      const { result } = Reply.parse(
        parsePayload(new TextDecoder().decode(body)),
      );
      if (result.isError === true)
        return failed("tool_error", `${tool} reported an error.`);
      const data = dataOf(result);
      if (data === undefined)
        return failed("empty", `${tool} returned nothing a page can show.`);
      return Buffer.byteLength(JSON.stringify(data)) > RESULT_MAX_BYTES
        ? failed("too_big", tooBig)
        : { tool, ok: true, data };
    } catch (e) {
      // Never the error's own text: it can hold a piece of the answer.
      if (e instanceof EngineError) return failed("too_big", tooBig);
      return signal.aborted
        ? failed("timeout", `${tool} did not answer in time.`)
        : failed(
            e instanceof Error ? e.name : "error",
            `${tool} could not be read.`,
          );
    }
  }

  async function run(viewerId: string, row: Row, key: string) {
    const at = deps.now();
    const signal = AbortSignal.timeout(RUN_MS);
    const unstarted = (reason: string, notice: string) => {
      deps.log(`warn: artifact live run ${row.id} ${reason}`);
      return { notice };
    };
    if (!(await artifactForbidIsLive(deps.db)))
      return unstarted("not_ready", NOT_READY);
    const { backends, problem } = await toolRules(deps);
    if (limit(viewerId) > 0) return { notice: TOO_MANY };
    if (!(await take(signal))) return unstarted("busy", BUSY);
    let results: LiveResult[];
    const why: string[] = [];
    try {
      const { token } = await mintMcpToken(deps.db, {
        userId: viewerId,
        clientKind: "artifact",
        subjectRef: null,
        scopes: ["mcp:read"],
        now: new Date(deps.now()),
        ttlMs: TOKEN_TTL_MS,
      });
      results = await Promise.all(
        withDates(row.query, deps.now()).calls.map(async (c) => {
          const error = problem(c.tool);
          if (error === null)
            return call(
              viewerId,
              token,
              c,
              backendOf(c.tool, backends),
              signal,
              why,
            );
          why.push("rule");
          return { tool: c.tool, ok: false as const, error };
        }),
      );
    } finally {
      give();
    }
    const ok = results.filter((r) => r.ok).length;
    if (ok === results.length) keep(key, at, { results });
    const reasons = [...new Set(why)]
      .map((r) => ` ${r}=${why.filter((w) => w === r).length}`)
      .join("");
    deps.log(
      `artifact: live run ${row.id} ok=${ok} failed=${results.length - ok}${reasons} ms=${deps.now() - at}`,
    );
    return { results };
  }

  /** `run`, which answers in time and never throws: what can't start is a notice, and a publish is saved either way. */
  async function answer(
    viewerId: string,
    row: Row,
    key: string,
  ): Promise<LiveRun> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<LiveRun>((resolve) => {
      timer = setTimeout(() => {
        deps.log(`warn: artifact live run ${row.id} gave up`);
        resolve({ notice: BROKEN });
      }, GIVE_UP_MS);
    });
    // Caught here and not after the race, so an error that comes too late is still logged.
    const done = run(viewerId, row, key).catch((e: unknown) => {
      deps.log(
        `error: artifact live run ${row.id} ${e instanceof Error ? e.name : "error"}`,
      );
      return { notice: BROKEN };
    });
    return Promise.race([done, late]).finally(() => clearTimeout(timer));
  }

  return (viewerId, row) => {
    const key = `${row.revision_id} ${viewerId}`;
    const hit = kept.get(key);
    // Kept from when the policy and rules were read, so no change to them is hidden for longer.
    if (hit !== undefined && deps.now() - hit.at < KEEP_MS)
      return Promise.resolve(JSON.parse(hit.json.toString("utf8")) as LiveRun);
    const shared = going.get(key);
    if (shared !== undefined) return shared;
    const started = answer(viewerId, row, key).finally(() => going.delete(key));
    going.set(key, started);
    return started;
  };
}

const runners = new WeakMap<ServerDeps, Runner>();

/** The server's one runner: its limits, kept results and running queries hold for the routes and the publish tool together. */
export function liveRunner(deps: ServerDeps): Runner {
  let r = runners.get(deps);
  if (r === undefined) {
    r = makeRunner(deps);
    runners.set(deps, r);
  }
  return r;
}
