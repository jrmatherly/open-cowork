import {
  computerState,
  projectComputer,
  REMOTE_DEVICE_REPORT_INTERVAL_SECONDS,
  refusal,
  remoteDeviceDesktopReportSchema,
  remoteDeviceUpdateRequestSchema,
} from "@open-cowork/contract";
import { type Context, Hono } from "hono";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireUser } from "../http/principal.js";
import { computersEnabled } from "./enabled.js";
import {
  computerOf,
  deviceView,
  disconnectComputer,
  ensureComputer,
  listComputers,
  removeComputer,
  renameComputer,
} from "./registry.js";

/** A member's own computers, for the desktop's Devices page. Always mounted: with `COMPUTERS` off, or for a session that is no desktop, there are none. */
export function computerRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const user = requireUser(deps);
  const isDesktop = (c: Context<AppEnv>) =>
    computersEnabled(deps) && (c.var.principal as Principal).via === "desktop";
  // The desktop stops asking only on 404 feature_disabled.
  const desktop = (
    c: Context<AppEnv>,
    refused = "Remote devices aren't available on this server.",
  ): Principal => {
    if (!isDesktop(c)) throw new HttpError(404, "feature_disabled", refused);
    return c.var.principal as Principal;
  };

  app.get("/v1/remote-devices", user, async (c) => {
    if (!isDesktop(c)) return c.json({ devices: [] });
    const rows = await listComputers(deps, desktop(c).userId);
    return c.json({ devices: rows.map((r) => deviceView(r, deps.now())) });
  });

  app.put("/v1/remote-devices/this-computer", user, async (c) => {
    const { userId, sessionId } = desktop(c);
    const { installId, label, platform, appVersion } = await readBody(
      c,
      remoteDeviceDesktopReportSchema,
    );
    const row = await ensureComputer(
      deps,
      { userId, runnerRef: installId },
      { label, platform, appVersion, sessionId },
    );
    return c.json({
      device: deviceView(row, deps.now()),
      reportAfterSeconds: REMOTE_DEVICE_REPORT_INTERVAL_SECONDS,
    });
  });

  app.post("/v1/remote-devices", user, () => {
    throw new HttpError(
      404,
      "feature_disabled",
      "Adding a virtual computer isn't available on this server. A Mac appears here when OpenWork is signed in on it.",
    );
  });

  app.get("/v1/remote-devices/:id", user, async (c) => {
    const row = await computerOf(deps, desktop(c).userId, c.req.param("id"));
    return c.json({ device: deviceView(row, deps.now()), events: [] });
  });

  app.patch("/v1/remote-devices/:id", user, async (c) => {
    const { userId } = desktop(c);
    const { label } = await readBody(c, remoteDeviceUpdateRequestSchema);
    const row = await renameComputer(deps, userId, c.req.param("id"), label);
    return c.json({ device: deviceView(row, deps.now()) });
  });

  app.delete("/v1/remote-devices/:id", user, async (c) => {
    await removeComputer(deps, desktop(c).userId, c.req.param("id"));
    return c.json({ ok: true });
  });

  app.post("/v1/remote-devices/:id/disconnect", user, async (c) => {
    const { row, signedOut } = await disconnectComputer(
      deps,
      desktop(c),
      c.req.param("id"),
    );
    return c.json({ device: deviceView(row, deps.now()), signedOut });
  });

  // The desktop's engine asks on every prompt, and caches "off" only on 404 feature_disabled; an empty list reads as enabled.
  app.get("/v1/computers", user, async (c) => {
    const { userId } = desktop(c, "Computers aren't available on this server.");
    const rows = await listComputers(deps, userId);
    return c.json({
      computers: rows.map((row) => {
        const { platform, lastSeenAt, ...device } = deviceView(row, deps.now());
        const computer = projectComputer({ ...device, ownerMemberId: userId });
        return {
          ...computer,
          platform,
          state: computerState(computer),
          lastSeenAt,
          access: null,
          // Work goes only from one computer's runner to another, never from a session.
          reach: refusal("not_available_yet", row),
        };
      }),
    });
  });

  return app;
}
