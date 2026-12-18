import { Hono } from "hono";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { type Principal, requireDesktop } from "../http/principal.js";
import { claimNotification, listNotifications } from "./service.js";

/** The desktop's feed and claim. Senders use the notify tool, never these paths. */
export function notificationRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const desktop = requireDesktop(deps);

  app.get("/v1/notifications", desktop, async (c) => {
    const n = Number(c.req.query("limit"));
    const limit = Number.isInteger(n) && n >= 1 && n <= 100 ? n : 20;
    const { userId } = c.var.principal as Principal;
    return c.json({
      notifications: await listNotifications(deps, userId, limit),
    });
  });

  app.post("/v1/notifications/:id/desktop-claim", desktop, async (c) => {
    const { userId } = c.var.principal as Principal;
    const claimed = await claimNotification(deps, userId, c.req.param("id"));
    if (claimed === null) throw new HttpError(404, "not_found");
    return c.json({ claimed });
  });

  return app;
}
