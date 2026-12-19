import { Hono } from "hono";
import type { AppEnv } from "../../deps.js";
import { drainBody } from "./direct-transfers.js";

export const QUIET_POSTS = [
  "/v1/telemetry/ingest",
  "/v1/org/feature-usage",
  "/v1/diagnostics/desktop-startup",
] as const;

/**
 * Fixed "off" answers to the desktop's reporting calls (MIT client v0.18.81, D77): they read no data and need no session.
 * The client never reads the telemetry answer (`den-telemetry.ts`), resolves feature usage on any 2xx (`den.ts`),
 * clears the startup report on 2xx where a 401 would resend it every launch (`startup-diagnostics.ts`), and sends
 * model analytics only when settings say `enabled` (`models-task-analytics.ts`).
 */
export function quietRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  for (const path of QUIET_POSTS) {
    app.post(path, async (c) => {
      await drainBody(c);
      return c.body(null, 204);
    });
  }
  app.get("/v1/inference/analytics/settings", (c) =>
    c.json({ enabled: false }),
  );
  return app;
}
