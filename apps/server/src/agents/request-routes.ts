import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv, ServerDeps } from "../deps.js";
import { clientIp } from "../http/client-ip.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireUser } from "../http/principal.js";
import { decideRequest, listRequests } from "./requests.js";
import { agentsOn } from "./routes.js";
import { personOf } from "./service.js";
import { accessTo, liveAccess, requireRole } from "./shares.js";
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
  const caller = (c: Context<AppEnv>) => (c.var.principal as Principal).userId;
  const BASE = "/v1/personal-agents/:id/requests";

  // Polled every 1.5 s while a turn runs: Postgres only, no cluster call.
  app.get(BASE, ...guard, async (c) => {
    const access = await accessTo(deps, c.req.param("id"), caller(c));
    requireRole(access, "owner");
    const a = access.agent;
    const [rows, owner] = await Promise.all([
      listRequests(deps, a.id),
      personOf(deps.db, a.user_id),
    ]);
    return c.json({ items: rows.map((r) => requestOf(r, a, owner)) });
  });

  app.post(`${BASE}/:rid/decision`, ...guard, async (c) => {
    const access = await liveAccess(deps, c.req.param("id"), caller(c));
    requireRole(access, "owner");
    const a = access.agent;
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
    return c.json(requestOf(r, a, await personOf(deps.db, a.user_id)));
  });

  return app;
}
