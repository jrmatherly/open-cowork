import { type Context, Hono } from "hono";
import { z } from "zod";
import type { Actor } from "../automations/service.js";
import type { AppEnv, ServerDeps } from "../deps.js";
import { clientIp } from "../http/client-ip.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireUser } from "../http/principal.js";
import { agentsOn } from "./routes.js";
import { personOf } from "./service.js";
import {
  type AgentAccess,
  accessTo,
  listShares,
  liveAccess,
  removeShare,
  requireRole,
  setShare,
} from "./shares.js";
import { shareOf, storable } from "./view.js";

// The client's setPersonalAgentShareSchema (personal-agents.ts).
const SetShare = z.strictObject({ role: z.enum(["manager", "collaborator"]) });

/** Who an agent is shared with; each route answers the whole list. */
export function agentShareRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // Per route, not on a prefix: requireUser's 401 would otherwise make every path under it count as served.
  const guard = [requireUser(deps), agentsOn(deps)] as const;
  const caller = (c: Context<AppEnv>) => (c.var.principal as Principal).userId;
  const actor = (c: Context<AppEnv>): Actor => ({
    userId: caller(c),
    ip: clientIp(c, deps.config),
  });
  const memberOf = (id: string) => {
    if (!storable(id)) throw new HttpError(404, "not_found");
    return id;
  };
  const answer = async ({ agent }: AgentAccess) => ({
    owner: await personOf(deps.db, agent.user_id),
    items: (await listShares(deps.db, agent.id)).map(shareOf),
  });
  const BASE = "/v1/personal-agents/:id/shares";

  app.get(BASE, ...guard, async (c) => {
    const a = await accessTo(deps, c.req.param("id"), caller(c));
    requireRole(a, "owner", "manager");
    return c.json(await answer(a));
  });

  app.put(`${BASE}/:memberId`, ...guard, async (c) => {
    const a = await liveAccess(deps, c.req.param("id"), caller(c));
    // Before the body, so a caller who may not share gets 403 whatever they send.
    requireRole(a, "owner", "manager");
    const { role } = await readBody(c, SetShare);
    await setShare(deps, a, memberOf(c.req.param("memberId")), role, actor(c));
    return c.json(await answer(a));
  });

  app.delete(`${BASE}/:memberId`, ...guard, async (c) => {
    const a = await liveAccess(deps, c.req.param("id"), caller(c));
    await removeShare(
      deps,
      a,
      memberOf(c.req.param("memberId")),
      actor(c),
      // biome-ignore lint/style/noNonNullAssertion: the guard has checked it.
      (id) => deps.agents!.turns.endThread(id),
    );
    return c.json(await answer(a));
  });

  return app;
}
