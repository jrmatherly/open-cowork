import { Hono } from "hono";
import type { AppEnv, ServerDeps } from "../deps.js";
import { clientIp } from "../http/client-ip.js";
import { type Principal, requireAdmin } from "../http/principal.js";
import { agentsOn } from "./routes.js";

const BASE = "/api/admin/personal-agents";

/** The admin list and purge (D40, D43). No portal page: an administrator calls them with an admin session. */
export function agentAdminRoutes(deps: ServerDeps): Hono<AppEnv> {
  // biome-ignore lint/style/noNonNullAssertion: agentsOn has checked it.
  const agents = () => deps.agents!;
  // The admin check first, so a member gets 403 even with agents off.
  return new Hono<AppEnv>()
    .get(BASE, requireAdmin(deps), agentsOn(deps), async (c) =>
      c.json({ items: await agents().service.adminList() }),
    )
    .delete(`${BASE}/:id`, requireAdmin(deps), agentsOn(deps), async (c) => {
      const { service, turns } = agents();
      await service.purge(
        c.req.param("id"),
        {
          userId: (c.var.principal as Principal).userId,
          ip: clientIp(c, deps.config),
        },
        (id) => turns.stop(id),
      );
      return c.body(null, 204);
    });
}
