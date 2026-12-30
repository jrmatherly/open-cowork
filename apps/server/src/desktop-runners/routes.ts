import { type Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { AppEnv, ServerDeps } from "../deps.js";
import { settleHeldBy, workOf } from "../desktop-automations/runs.js";
import { clientIp } from "../http/client-ip.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireDesktop } from "../http/principal.js";
import { runnerHub } from "./hub.js";
import {
  liveRunner,
  registerRunner,
  saveAccess,
  saveInventory,
} from "./registry.js";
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

/** Under the usual idle limits of what is between us and the computer. */
const KEEP_ALIVE_MS = 25_000;

/** Room for the client's 256 KiB result and what is around it. */
const RESULT_BODY_MAX = 300_000;

/** Connects the computer and answers its token. Both token routes end here, so one computer has one runner whichever it calls. */
export const connectRunner =
  (deps: ServerDeps, registration: typeof Registration) =>
  async (c: Context<AppEnv>) => {
    const p = c.var.principal as Principal;
    const reg = await readBody(c, registration);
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
  };

/** What a member's computer calls to take work. Always mounted: with `DESKTOP_RUNNERS` off, each call is refused. */
export function desktopRunnerRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const runner = requireRunner(deps);

  /** Tasks first, because they wait 10 minutes at most. A token kept only for its run may start nothing. */
  const workFor = async (r: RunnerCaller) =>
    r.heldOnly
      ? []
      : [
          ...((await deps.remoteSessions?.desktop.work(r)) ?? []),
          ...(await workOf(deps, r)),
        ];

  app.post(
    "/v1/session-runners/token",
    requireDesktop(deps),
    async (_c, next) => {
      // The desktop disconnects quietly on this 404.
      if (!deps.config.desktopRunners)
        throw new HttpError(404, "feature_disabled");
      await next();
    },
    connectRunner(deps, Registration),
  );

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
  app.get(
    "/v1/automation-runner/work",
    async (c, next) => {
      c.set("arrivedAt", new Date(deps.now()));
      await next();
    },
    runner,
    async (c) => {
      const r = c.var.runner as RunnerCaller;
      await settleHeldBy(deps, r, c.var.arrivedAt as Date);
      return c.json({
        items: await workFor(r),
        sessionAccess: SESSION_ACCESS,
      });
    },
  );

  // The computer reads its work on each event, and every 60 s without one.
  app.get("/v1/automation-runners/events", runner, (c) => {
    // Hono answers a HEAD through its GET and drops the body, so nothing would ever end the stream.
    if (c.req.method === "HEAD") return c.body(null, 405, { allow: "GET" });
    const r = c.var.runner as RunnerCaller;
    const res = streamSSE(c, async (stream) => {
      let cursor = 0;
      const wake = () => {
        const type = "remote_session_work_available";
        const data = JSON.stringify({ type, cursor: String(++cursor) });
        void stream.writeSSE({ event: type, data });
      };
      const { promise: over, resolve: end } = Promise.withResolvers<void>();
      const unsubscribe = runnerHub.subscribe(r.runnerId, wake, end);
      stream.onAbort(end);
      const timer = setInterval(
        () => void stream.write(":\n\n"),
        KEEP_ALIVE_MS,
      );
      try {
        // Only now: a revocation since the token check closed the streams it found.
        if ((await liveRunner(deps, r.userId, r.runnerId)) === null) return;
        // Queued while no stream was open; a stop would expire before the next poll.
        if ((await workFor(r)).length > 0) wake();
        await over;
      } catch (e) {
        // The headers are sent, so all that is left is to end it: the computer opens another.
        deps.log(
          `error: desktop-runners events ${e instanceof Error ? e.name : "error"}`,
        );
      } finally {
        clearInterval(timer);
        unsubscribe();
      }
    });
    // Compressed, the events would wait in the gateway for a full block.
    res.headers.set("cache-control", "no-store, no-transform");
    return res;
  });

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
