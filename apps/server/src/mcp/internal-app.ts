import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppEnv, ServerDeps } from "../deps.js";
import { coworkFilesRpc } from "../direct/files-backend.js";
import { HttpError, loggedPath, toErrorBody } from "../http/errors.js";
import { MEMBER_TOOLS, memberToolsRpc } from "../member-tools/mcp.js";
import {
  remoteSessionCaller,
  remoteSessionRpc,
} from "../remote-sessions/mcp.js";
import { memberSkillsOn } from "../skills/current.js";
import { catalogFor } from "../skills/private.js";
import { stsRoute } from "../upstream/sts-route.js";
// new code: Wave 3 workspace tools.
import { workspaceTools } from "../workspace-tools/tools.js";
import { pageBackends } from "./cedar/compile.js";
import { connectCard, connectQuery } from "./connect-card.js";
import { helperRpc, isRecord, pageServers, type Reply } from "./helper-rpc.js";

const bodyOf = (c: Context<AppEnv>): Promise<unknown> =>
  c.req.json().catch(() => undefined);
const answer = (c: Context<AppEnv>, reply: Reply) =>
  reply.body === null
    ? c.body(null, reply.status)
    : c.json(reply.body, reply.status);
const bearerOf = (c: Context<AppEnv>) =>
  /^Bearer (\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
/**
 * What needs the caller's own catalogue. `resources/list` must stay out: stock vMCP
 * caches it per member, not per client, so a private address there would reach their automations.
 */
const OWN_CATALOG = new Set<unknown>(["resources/read", "tools/call"]);
const notAllowed = (c: Context<AppEnv>) =>
  c.json({ error: "method_not_allowed" }, 405);

/**
 * The `:8081` listener vMCP calls by Service name. Envoy never routes it, so it
 * has no host gate; the NetworkPolicy is its fence.
 */
export function internalApp(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  const pages = pageServers(
    deps.config.publicUrl,
    pageBackends(deps.config.mcp?.appResources),
  );
  let warned = false;
  app.post("/mcp/helper", async (c) => {
    const body = await bodyOf(c);
    if (!isRecord(body) || !OWN_CATALOG.has(body.method))
      return answer(
        c,
        helperRpc(body, deps.skills?.current(), undefined, pages),
      );
    const bearer = bearerOf(c);
    const query = connectQuery(body.params);
    // Without the exchange every private skill and connect card is missing and nothing else says why. Once: each index read comes here.
    if (
      bearer === undefined &&
      (memberSkillsOn(deps) || query !== undefined) &&
      !warned
    ) {
      warned = true;
      deps.log(
        "warn: helper called without a member token; members' own skills and the connect card need the token exchange on vMCP's helper entry",
      );
    }
    const [catalog, card] = await Promise.all([
      catalogFor(deps, bearer),
      connectCard(deps, bearer, query),
    ]);
    return answer(c, helperRpc(body, catalog, card, pages));
  });
  app.on(["GET", "DELETE"], "/mcp/helper", notAllowed);
  // The STS exists only with Part C's secret; the helper runs without it.
  if (deps.config.mcp?.exchangeClientSecret !== undefined) {
    app.route("/", stsRoute(deps));
    // The agent backends get the token this exchange echoes.
    app.post("/mcp/cowork-files", async (c) => {
      const auth = c.req.header("authorization");
      const body = await bodyOf(c);
      return answer(
        c,
        await coworkFilesRpc(deps, auth, body, c.req.raw.signal),
      );
    });
    app.on(["GET", "DELETE"], "/mcp/cowork-files", notAllowed);
    app.post(
      "/mcp/member-tools",
      // Without it the route parses a body of any size before zod runs.
      bodyLimit({
        maxSize: 5 * 1024 * 1024,
        onError: () => {
          throw new HttpError(
            413,
            "payload_too_large",
            "The request body is too large",
          );
        },
      }),
      async (c) => {
        const bearer = bearerOf(c);
        const body = await bodyOf(c);
        // Passed explicitly: the route test swaps MEMBER_TOOLS via vi.mock, which a default parameter's binding would miss.
        return answer(
          c,
          await memberToolsRpc(deps, bearer, body, [
            ...MEMBER_TOOLS,
            ...workspaceTools(deps),
          ]),
        );
      },
    );
    app.on(["GET", "DELETE"], "/mcp/member-tools", notAllowed);
  }
  // C3's agent tools; vMCP sends the token its exchange echoed (S1).
  if (deps.remoteSessions !== undefined) {
    app.post("/mcp/remote-session", async (c) => {
      const bearer = bearerOf(c);
      const caller = async () =>
        bearer === undefined ? null : remoteSessionCaller(deps, bearer);
      return answer(c, await remoteSessionRpc(deps, caller, await bodyOf(c)));
    });
    app.on(["GET", "DELETE"], "/mcp/remote-session", notAllowed);
  }

  app.notFound((c) => c.json({ error: "not_found" }, 404));
  app.onError((e, c) => {
    const [status, body] = toErrorBody(e);
    if (status === 500) {
      deps.log(`error: internal ${c.req.method} ${loggedPath(c)} ${e.name}`);
    }
    return c.json(body, status);
  });
  return app;
}
