import { Hono } from "hono";
import type { AppEnv, ServerDeps } from "../deps.js";
import { clientIp } from "../http/client-ip.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireDesktop } from "../http/principal.js";
import { registerRunner, saveAccess, saveInventory } from "./registry.js";
import {
  mintRunnerToken,
  type RunnerCaller,
  requireRunner,
  tokenHead,
} from "./tokens.js";
import {
  CommandComplete,
  Inventory,
  Progress,
  Registration,
  RequestComplete,
  SessionReport,
} from "./wire.js";

/** On every answer that can carry it: one work answer without it makes the computer take tasks its owner never allowed (measured). */
export const SESSION_ACCESS = { ceiling: "created", optIn: true } as const;

/** Room for the client's 256 KiB result and what is around it. */
const RESULT_BODY_MAX = 300_000;

/** What a member's computer calls to take work. Always mounted: with `DESKTOP_RUNNERS` off, each call is refused. */
export function desktopRunnerRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const runner = requireRunner(deps);

  app.post("/v1/session-runners/token", requireDesktop(deps), async (c) => {
    // The desktop disconnects quietly on this 404.
    if (!deps.config.desktopRunners)
      throw new HttpError(404, "feature_disabled");
    const p = c.var.principal as Principal;
    const reg = await readBody(c, Registration);
    const ip = clientIp(c, deps.config);
    const owner = {
      userId: p.userId,
      orgId: p.orgId,
      runnerRef: reg.runnerId,
      capabilities: reg.capabilities,
    };
    // First, so a refused token leaves no computer connected and no notice sent.
    tokenHead(deps, owner, deps.now());
    const { runner: row } = await registerRunner(deps, p, reg, ip);
    const minted = await mintRunnerToken(deps, { ...owner, id: row.id }, ip);
    return c.json({ ...minted, eventsPath: "/v1/automation-runners/events" });
  });

  app.put("/v1/automation-runner/inventory", runner, async (c) => {
    const { runnerId } = c.var.runner as RunnerCaller;
    await saveInventory(deps, runnerId, await readBody(c, Inventory));
    return c.json({ ok: true, updatedAt: deps.now() });
  });

  app.put("/v1/session-runners/sessions", runner, async (c) => {
    await saveAccess(
      deps,
      c.var.runner as RunnerCaller,
      await readBody(c, SessionReport),
      clientIp(c, deps.config),
    );
    return c.json({
      ok: true,
      updatedAt: deps.now(),
      sessionAccess: SESSION_ACCESS,
    });
  });

  // A failure here is a 500, which leaves the computer's last policy in place.
  app.get("/v1/automation-runner/work", runner, async (c) =>
    c.json({
      items:
        (await deps.remoteSessions?.desktop.work(
          c.var.runner as RunnerCaller,
        )) ?? [],
      sessionAccess: SESSION_ACCESS,
    }),
  );

  // Before the body is read, so a server without remote sessions answers 404 to any.
  const tasks = (missing = "command_not_found") => {
    if (deps.remoteSessions === undefined) throw new HttpError(404, missing);
    return deps.remoteSessions.desktop;
  };

  app.post("/v1/remote-session-commands/:id/claim", runner, async (c) =>
    c.json({
      assignment: await tasks().claimCommand(
        c.var.runner as RunnerCaller,
        c.req.param("id"),
      ),
    }),
  );

  app.post("/v1/remote-session-commands/:id/complete", runner, async (c) => {
    return c.json({
      command: await tasks().completeCommand(
        c.var.runner as RunnerCaller,
        c.req.param("id"),
        await readBody(c, CommandComplete),
      ),
    });
  });

  app.post("/v1/remote-session-commands/:id/session", runner, async (c) => {
    await tasks().reportProgress(
      c.var.runner as RunnerCaller,
      c.req.param("id"),
      await readBody(c, Progress),
    );
    return c.json({ ok: true });
  });

  app.get("/v1/remote-session-requests/pending", runner, async (c) =>
    c.json({
      items:
        (await deps.remoteSessions?.desktop.pendingRequests(
          c.var.runner as RunnerCaller,
        )) ?? [],
    }),
  );

  app.post("/v1/remote-session-requests/:id/claim", runner, async (c) =>
    c.json({
      assignment: await tasks("request_not_found").claimRequest(
        c.var.runner as RunnerCaller,
        c.req.param("id"),
      ),
    }),
  );

  app.post("/v1/remote-session-requests/:id/complete", runner, async (c) => {
    const desktop = tasks("request_not_found");
    // On this 400 the computer reports the request as failed instead.
    if ((await c.req.arrayBuffer()).byteLength > RESULT_BODY_MAX)
      throw new HttpError(400, "invalid_request");
    return c.json({
      request: await desktop.completeRequest(
        c.var.runner as RunnerCaller,
        c.req.param("id"),
        await readBody(c, RequestComplete),
      ),
    });
  });

  return app;
}
