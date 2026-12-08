import { Hono } from "hono";
import type { AppEnv, ServerDeps } from "../../deps.js";
import { type Principal, requireAdmin } from "../principal.js";

export function adminMeRoutes(deps: ServerDeps) {
  return new Hono<AppEnv>().get("/api/admin/me", requireAdmin(deps), (c) => {
    const p = c.var.principal as Principal;
    return c.json({
      user: { id: p.userId, email: p.email, name: p.name },
      isAdmin: true,
      groups: p.groups,
    });
  });
}
