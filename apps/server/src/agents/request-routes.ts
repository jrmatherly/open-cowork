import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv, ServerDeps } from "../deps.js";
import { clientIp } from "../http/client-ip.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireUser } from "../http/principal.js";
import { decideRequest, listRequests } from "./requests.js";
import { agentsOn } from "./routes.js";
import { ownerOf } from "./service.js";
import { requestOf } from "./view.js";

// decidePersonalAgentRequestSchema (personal-agents.ts); only approve and deny apply to a change.
const Decision = z.strictObject({
  decision: z.enum([
    "deny",
    "allow_once",
    "always_allow",
    "approve",
    "turn_on",
  ]),
});

/** D41: the agent's change requests, and the owner's answer to one. */
export function agentRequestRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // Per route, not on a prefix: requireUser's 401 would otherwise make every path under it count as served.
  const guard = [requireUser(deps), agentsOn(deps)] as const;
  // biome-ignore lint/style/noNonNullAssertion: the guard has checked it.
  const agents = () => deps.agents!.service;
  const caller = (c: Context<AppEnv>) => (c.var.principal as Principal).userId;
  const BASE = "/v1/personal-agents/:id/requests";

  // Polled every 1.5 s while a turn runs: Postgres only, no cluster call.
  app.get(BASE, ...guard, async (c) => {
    const a = await agents().owned(c.req.param("id"), caller(c));
    const [rows, owner] = await Promise.all([
      listRequests(deps, a.id),
      ownerOf(deps.db, a.user_id),
    ]);
    return c.json({ items: rows.map((r) => requestOf(r, a, owner)) });
  });

  app.post(`${BASE}/:rid/decision`, ...guard, async (c) => {
    const a = await agents().live(c.req.param("id"), caller(c));
    const { decision } = await readBody(c, Decision);
    if (decision !== "approve" && decision !== "deny")
      throw new HttpError(
        400,
        "invalid_request",
        "Only approve and deny apply to a change request.",
      );
    const r = await decideRequest(deps, a, c.req.param("rid"), decision, {
      userId: caller(c),
      ip: clientIp(c, deps.config),
    });
    return c.json(requestOf(r, a, await ownerOf(deps.db, a.user_id)));
  });

  return app;
}
