import { type Context, Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { adminWrite } from "../admin/audit-write.js";
import type { AppEnv, ServerDeps } from "../deps.js";
import { runsOf } from "../desktop-automations/runs.js";
import { clientIp } from "../http/client-ip.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireAdmin } from "../http/principal.js";
import { listOfferedModels } from "../models/offered.js";
import { isProviderId } from "../upstream/providers.js";
import {
  listConnectionsForUser,
  setAutomationOptIn,
} from "../upstream/store.js";
import { AutomationInput } from "./schema.js";
import { type Actor, onAComputer } from "./service.js";

// Without the default, an absent timeZone would reset the stored zone; the service validates the merged input.
// Agent routines are made only through the agent's own routes, which check the agent.
const AdminInput = AutomationInput.omit({ agentId: true, placement: true });
const Patch = AdminInput.partial().extend({
  timeZone: z.string().optional(),
});
const OptIn = z.strictObject({ allowAutomations: z.boolean() });

const BASE = "/api/admin/automations";

/** 503 automations_not_configured unless OCW_AUTOMATION_IMAGE is set; place it after the auth check. */
export const automationsOn =
  (deps: ServerDeps): MiddlewareHandler<AppEnv> =>
  async (_c, next) => {
    if (deps.automations === undefined)
      throw new HttpError(503, "automations_not_configured");
    await next();
  };

/** The Automations page API. The service writes the audit rows; only the opt-in PUT and the log read audit here. */
export function automationAdminRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // The admin check first, so a non-admin gets 403 even with automations off.
  app.use(`${BASE}/*`, requireAdmin(deps), automationsOn(deps));
  // biome-ignore lint/style/noNonNullAssertion: the middleware above has checked it.
  const service = () => deps.automations!.service;

  const principal = (c: Context<AppEnv>) => c.var.principal as Principal;
  const actor = (c: Context<AppEnv>): Actor => ({
    userId: principal(c).userId,
    ip: clientIp(c, deps.config),
  });

  app.get(`${BASE}/models`, async (c) =>
    c.json({ models: await listOfferedModels(deps) }),
  );

  app.get(BASE, async (c) => c.json({ automations: await service().list() }));

  app.post(BASE, async (c) => {
    const body = await readBody(c, AdminInput);
    return c.json(await service().create(body, actor(c)), 201);
  });

  app.get(`${BASE}/:id`, async (c) =>
    c.json(await service().get(c.req.param("id"))),
  );

  app.patch(`${BASE}/:id`, async (c) => {
    const patch = await readBody(c, Patch);
    const pause = patch.enabled === false && Object.keys(patch).length === 1;
    return c.json(
      await service().update(c.req.param("id"), patch, actor(c), {
        check: (a) => {
          if (a.execution_target === "desktop" && !pause) throw onAComputer();
        },
      }),
    );
  });

  app.delete(`${BASE}/:id`, async (c) => {
    await service().remove(c.req.param("id"), actor(c));
    return c.body(null, 204);
  });

  app.post(`${BASE}/:id/run`, async (c) => {
    const { jobName } = await service().runNow(c.req.param("id"), actor(c));
    return c.json({ jobName }, 202);
  });

  app.get(`${BASE}/:id/runs`, async (c) => {
    const a = await service().row(c.req.param("id"));
    if (a.execution_target === "cloud")
      return c.json({ runs: await service().history(a.id) });
    // Times and outcome only: what a run on a member's computer said is theirs.
    const runs = (await runsOf(deps, a.id)).map((r) => ({
      jobName: r.id,
      trigger: r.trigger === "manual" ? "manual" : "schedule",
      startedAt: r.started_at?.toISOString() ?? null,
      finishedAt: r.finished_at?.toISOString() ?? null,
      status: r.status,
    }));
    return c.json({ runs });
  });

  app.get(`${BASE}/:id/runs/:jobName/log`, async (c) => {
    const id = c.req.param("id");
    const jobName = c.req.param("jobName");
    // Read outside adminWrite (it calls the cluster and deps.db); a failed read is audited as an error row.
    let failed: { e: unknown } | undefined;
    let text = "";
    try {
      text = await service().runLog(id, jobName);
    } catch (e) {
      failed = { e };
    }
    await adminWrite(
      deps,
      c,
      {
        action: "automation.log_read",
        targetType: "automation",
        targetId: id,
        after: { jobName },
      },
      async () => {
        if (failed !== undefined) throw failed.e;
      },
    );
    return c.text(text);
  });

  app.get(`${BASE}/:id/upstream`, async (c) => {
    const a = await service().row(c.req.param("id"));
    return c.json({
      connections: await listConnectionsForUser(deps.db, a.user_id),
    });
  });

  // D19: only the owner opts in, for all their automations; no connection for the provider changes nothing.
  app.put(`${BASE}/:id/upstream/:provider`, async (c) => {
    const provider = c.req.param("provider");
    if (!isProviderId(provider)) throw new HttpError(404, "not_found");
    const { allowAutomations: allow } = await readBody(c, OptIn);
    const a = await service().row(c.req.param("id"));
    if (principal(c).userId !== a.user_id)
      throw new HttpError(403, "owner_only");
    await setAutomationOptIn(deps.db, a.user_id, provider, allow);
    await adminWrite(
      deps,
      c,
      {
        action: "upstream.automation_opt_in",
        targetType: "user",
        targetId: a.user_id,
        after: { provider, allow },
      },
      async () => {},
    );
    return c.body(null, 204);
  });

  return app;
}
