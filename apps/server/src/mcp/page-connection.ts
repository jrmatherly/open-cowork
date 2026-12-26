import { type Context, Hono } from "hono";
import { z } from "zod";
import { isRestricted } from "../artifacts/query.js";
import { publishedRules } from "../artifacts/run.js";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { BEARER } from "../http/principal.js";
import { slidingWindow } from "../http/rate-limit.js";
import { memberToolCaller } from "../member-tools/mcp.js";
import { cappedBytes } from "../remote-sessions/engine.js";
import { pageBackends } from "./cedar/compile.js";
import {
  fail,
  type Id,
  isRecord,
  ok,
  opened,
  type Reply,
  text,
} from "./helper-rpc.js";
import { appHostForbidIsLive } from "./policy/versions.js";
import { parsePayload, singleRequest } from "./session.js";
import { MCP_SCOPES, MCP_TOOLS_URL, mintMcpToken } from "./tokens.js";

/**
 * One MCP address per service with a vetted app page (D108). A desktop opens the page and sends the
 * page's calls here, under the service's own tool names; we call vMCP as that member's desktop.
 */

export const ASKED =
  "Your organization asks before this tool runs, so a page can't use it. Ask in the chat instead.";
const UNREACHABLE = "The service could not be reached. Try again.";
const NO_TOOLS =
  "This service is not available right now. Check that it is connected, then try again.";
const UNSURE =
  "No answer came back. The action may have run, so check before you try again.";

// One page call is three requests: the tool list, the page and the call.
const REQUESTS_PER_MINUTE = 700;
// Each may hold a whole answer for a minute, and a page can loop a read-only tool without a click.
const OPEN_AT_ONCE = 16;
const INNER_MS = 60_000;
const ANSWER_MAX_BYTES = 8 * 1024 * 1024;

/** Written by our vMCP (images/vmcp, part 8), which drops a backend's own: a name alone doesn't say where its prefix ends. */
const MARK = "open-cowork/tool";
const NOTE = "openwork/mcpApp";

const Listing = z.object({
  tools: z.array(
    z.looseObject({
      name: z.string(),
      _meta: z
        .looseObject({
          [MARK]: z
            .object({ backend: z.string(), name: z.string() })
            .optional(),
        })
        .optional(),
    }),
  ),
  nextCursor: z.string().optional(),
});
const RpcError = z.looseObject({ code: z.number(), message: z.string() });

/** The JSON-RPC error vMCP answered with, which the page may see. */
class Refused extends Error {
  constructor(readonly error: z.infer<typeof RpcError>) {
    super();
  }
}

/** No answer we can use. `code` is safe to log. */
class Unusable extends Error {
  constructor(readonly code: string) {
    super();
  }
}

type Ask = (
  method: string,
  params: { name?: string; uri?: string; [k: string]: unknown },
) => Promise<Record<string, unknown>>;

/** Asks vMCP as the member's desktop. The token names no session, so it bounds none of the desktop's own. */
async function asDesktop(
  deps: ServerDeps,
  userId: string,
  hungUp: AbortSignal,
): Promise<Ask> {
  const { token } = await mintMcpToken(deps.db, {
    userId,
    clientKind: "desktop",
    subjectRef: null,
    scopes: [...MCP_SCOPES],
    now: new Date(deps.now()),
    ttlMs: INNER_MS,
  });
  const signal = AbortSignal.any([hungUp, AbortSignal.timeout(INNER_MS)]);
  return async (method, params) => {
    const res = await singleRequest(
      MCP_TOOLS_URL(deps.config.publicUrl),
      token,
      deps.fetch ?? fetch,
      "open-cowork-app-page",
      method,
      params,
      signal,
    );
    const body = await cappedBytes(res, ANSWER_MAX_BYTES);
    let reply: unknown;
    try {
      reply = parsePayload(new TextDecoder().decode(body));
    } catch {}
    if (!isRecord(reply)) throw new Unusable(`http_${res.status}`);
    // vMCP answers a refusal under 400 or 403, with the reason in the body.
    const refused = RpcError.safeParse(reply.error);
    if (refused.success) {
      // Under -32603 the text is Go's own, and can name an address inside the cluster.
      if (refused.data.code === -32603) throw new Unusable("rpc_-32603");
      throw new Refused(refused.data);
    }
    if (!isRecord(reply.result)) throw new Unusable(`http_${res.status}`);
    return reply.result;
  };
}

/** As the client decides it: a tool that says nothing is open to a page. One we can't read is not. */
const isForPages = (ui: unknown): boolean =>
  ui === undefined ||
  (isRecord(ui) &&
    (ui.visibility === undefined ||
      (Array.isArray(ui.visibility) && ui.visibility.includes("app"))));

/** `backend`'s tools, each with the full name vMCP and the organization's rules know it by. */
async function toolsOf(ask: Ask, backend: string) {
  const own: {
    fullName: string;
    forPages: boolean;
    tool: { name: string };
  }[] = [];
  let cursor: string | undefined;
  do {
    const page = Listing.parse(
      await ask("tools/list", cursor === undefined ? {} : { cursor }),
    );
    for (const t of page.tools) {
      const mark = t._meta?.[MARK];
      if (mark?.backend === backend)
        own.push({
          fullName: t.name,
          forPages: isForPages(t._meta?.ui),
          tool: { ...t, name: mark.name },
        });
    }
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return own;
}

/** The vendor's result, without the launch note vMCP wraps around it for desktops. */
function withoutNote(result: Record<string, unknown>) {
  const { structuredContent: s, ...rest } = result;
  if (!isRecord(s) || !isRecord(s._meta) || !(NOTE in s._meta)) return result;
  return { ...rest, structuredContent: s.structuredContent };
}

export function pageConnectionRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const limit = slidingWindow(deps.now, REQUESTS_PER_MINUTE, 60_000);
  const pages = deps.config.mcp?.appResources ?? [];
  const backends = pageBackends(pages);
  const open = new Map<string, number>();

  async function member(c: Context<AppEnv>): Promise<string> {
    const token = BEARER.exec(c.req.header("authorization") ?? "")?.[1];
    const caller =
      token === undefined ? null : await memberToolCaller(deps, token);
    // As introspection: without the forbid in force a page credential is no credential.
    if (caller?.kind !== "app-host" || !(await appHostForbidIsLive(deps.db)))
      throw new HttpError(401, "invalid_token");
    return caller.userId;
  }

  /** vMCP leaves a service that is down, or that the member can't use, out of a list that succeeds. */
  async function listed(ask: Ask, backend: string) {
    const own = await toolsOf(ask, backend);
    if (own.length === 0) deps.log(`warn: page ${backend} no_tools`);
    return own;
  }

  async function call(
    ask: Ask,
    backend: string,
    id: Id,
    params: Record<string, unknown>,
  ): Promise<Reply> {
    const [own, rules] = await Promise.all([
      listed(ask, backend),
      publishedRules(deps),
    ]);
    if (own.length === 0) return fail(id, -32603, NO_TOOLS);
    const found = own.find((t) => t.tool.name === params.name);
    if (found === undefined) return fail(id, -32602, "Unknown tool");
    // Quoted: the vendor chose the name, and a line break in it would start a forged log line.
    const name = JSON.stringify(found.tool.name);
    const log = (code: string) => deps.log(`page: ${backend} ${name} ${code}`);
    // The client checks this too, but a stolen credential comes without the client.
    if (!found.forPages) {
      log("not_for_pages");
      return fail(id, -32602, "This tool is not available to pages");
    }
    if (isRestricted(found.fullName, rules)) {
      log("rule");
      return ok(id, text(ASKED, true));
    }
    try {
      const result = await ask("tools/call", {
        name: found.fullName,
        arguments: params.arguments ?? {},
      });
      log(result.isError === true ? "tool_error" : "ok");
      return ok(id, withoutNote(result));
    } catch (e) {
      log(codeOf(e));
      if (e instanceof Refused) throw e;
      return fail(id, -32603, UNSURE);
    }
  }

  async function answer(
    c: Context<AppEnv>,
    userId: string,
    backend: string,
    body: unknown,
  ): Promise<Reply> {
    const asked = opened(backend, { tools: {}, resources: {} }, body);
    if ("status" in asked) return asked;
    const { id, method, params } = asked;
    const ask = () => asDesktop(deps, userId, c.req.raw.signal);
    try {
      switch (method) {
        case "tools/list":
          return ok(id, {
            tools: (await listed(await ask(), backend)).map((t) => t.tool),
          });
        case "resources/read": {
          // vMCP gives an address that two services share to the first by name.
          const [page] = pages
            .filter((p) => p.uri === params.uri)
            .sort((a, b) => (a.backend < b.backend ? -1 : 1));
          return page?.backend !== backend
            ? fail(id, -32002, "Resource not found")
            : ok(id, await (await ask())("resources/read", { uri: page.uri }));
        }
        case "tools/call":
          return await call(await ask(), backend, id, params);
        default:
          return fail(id, -32601, "Method not found");
      }
    } catch (e) {
      if (e instanceof Refused)
        return { status: 200, body: { jsonrpc: "2.0", id, error: e.error } };
      if (!c.req.raw.signal.aborted)
        deps.log(`error: page ${backend} ${codeOf(e)}`);
      return fail(id, -32603, UNREACHABLE);
    }
  }

  app.all("/mcp/agent/connections/:backend", async (c) => {
    const backend = c.req.param("backend");
    if (!backends.includes(backend)) throw new HttpError(404, "not_found");
    if (c.req.method !== "POST")
      return c.json({ error: "method_not_allowed" }, 405, { allow: "POST" });
    const userId = await member(c);
    const wait = limit(userId);
    if (wait > 0)
      return c.json({ error: "rate_limited" }, 429, {
        "retry-after": String(wait),
      });
    const now = open.get(userId) ?? 0;
    if (now >= OPEN_AT_ONCE)
      return c.json({ error: "rate_limited" }, 429, { "retry-after": "1" });
    open.set(userId, now + 1);
    let reply: Reply;
    try {
      reply = await answer(
        c,
        userId,
        backend,
        await c.req.json().catch(() => null),
      );
    } finally {
      const left = (open.get(userId) ?? 1) - 1;
      if (left === 0) open.delete(userId);
      else open.set(userId, left);
    }
    return reply.body === null
      ? c.body(null, reply.status)
      : c.json(reply.body, reply.status);
  });
  return app;
}

/** Never the error's own text: it can hold a piece of the answer. */
const codeOf = (e: unknown): string =>
  e instanceof Refused
    ? `refused_${e.error.code}`
    : e instanceof Unusable
      ? e.code
      : e instanceof Error
        ? e.name
        : "error";
