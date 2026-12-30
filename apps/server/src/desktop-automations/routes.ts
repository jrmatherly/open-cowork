import { type Context, Hono, type MiddlewareHandler } from "hono";
import type { AppEnv, ServerDeps } from "../deps.js";
import { connectRunner } from "../desktop-runners/routes.js";
import { type RunnerCaller, requireRunner } from "../desktop-runners/tokens.js";
import { AutomationRegistration } from "../desktop-runners/wire.js";
import { HttpError, readBody } from "../http/errors.js";
import { requireDesktop } from "../http/principal.js";
import { desktopAutomationsOn } from "./enabled.js";
import { claimRun, completeRun, heartbeatRun, recordEvent } from "./runs.js";
import { Heartbeat, RunEvent, RunResult } from "./wire.js";

/** What a member's computer calls to run its automations. Always mounted: with the switch off, each call is refused. */
export function desktopAutomationRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const on: MiddlewareHandler<AppEnv> = async (_c, next) => {
    if (!desktopAutomationsOn(deps))
      throw new HttpError(404, "feature_disabled");
    await next();
  };
  const guard = [on, requireRunner(deps)] as const;
  const runner = (c: Context<AppEnv>) => c.var.runner as RunnerCaller;

  // Instead of the session route: one runner then takes both kinds of work.
  app.post(
    "/v1/automation-runners/token",
    requireDesktop(deps),
    on,
    connectRunner(deps, AutomationRegistration),
  );

  app.post("/v1/automation-runs/:id/claim", ...guard, async (c) =>
    c.json({
      assignment: await claimRun(deps, runner(c), c.req.param("id")),
    }),
  );

  app.post("/v1/automation-runs/:id/heartbeat", ...guard, async (c) => {
    const { attempt } = await readBody(c, Heartbeat);
    return c.json(
      await heartbeatRun(deps, runner(c), c.req.param("id"), attempt),
    );
  });

  app.post("/v1/automation-runs/:id/events", ...guard, async (c) => {
    await recordEvent(
      deps,
      runner(c),
      c.req.param("id"),
      await readBody(c, RunEvent),
    );
    return c.json({ ok: true });
  });

  app.post("/v1/automation-runs/:id/complete", ...guard, async (c) => {
    await completeRun(
      deps,
      runner(c),
      c.req.param("id"),
      await readBody(c, RunResult),
    );
    return c.json({ ok: true });
  });

  return app;
}
