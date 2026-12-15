import { type Context, Hono } from "hono";
import type { AppEnv, ServerDeps } from "../deps.js";
import { type Principal, requireUser } from "../http/principal.js";
import { automationsOn } from "./admin-routes.js";
import { detailOf, jobsByAutomation } from "./member-view.js";

/** The desktop's Automations page (D37): each route answers only for the caller's own rows. */
export function automationMemberRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // Per route, not on a prefix: requireUser's 401 would otherwise make every path under it count as served.
  const guard = [requireUser(deps), automationsOn(deps)] as const;
  // biome-ignore lint/style/noNonNullAssertion: the guard has checked it.
  const on = () => deps.automations!;
  const caller = (c: Context<AppEnv>) => (c.var.principal as Principal).userId;

  app.get("/v1/automations", ...guard, async (c) => {
    const { service, cluster } = on();
    const userId = caller(c);
    // Together is safe: the Job list is by the caller's own label and kept only under the caller's row ids.
    const [rows, jobs] = await Promise.all([
      service.listOwned(userId),
      cluster.listOwnerJobs(userId),
    ]);
    // Grouped by the caller's own row ids, so another owner's Job under a colliding label shows nowhere.
    const byId = jobsByAutomation(jobs);
    const now = deps.now();
    const items = rows.map((a) => detailOf(a, byId.get(a.id) ?? [], now));
    return c.json({ items, nextCursor: null });
  });

  app.get("/v1/automations/:id", ...guard, async (c) => {
    const { service, cluster } = on();
    const a = await service.owned(c.req.param("id"), caller(c));
    return c.json(detailOf(a, await cluster.listJobs(a.id), deps.now()));
  });

  return app;
}
