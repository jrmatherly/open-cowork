import {
  COMPUTER_SHELL_RUNNER_CAPABILITY,
  type Computer,
  cloudChatSelectionSchema,
  computerAccessReportSchema,
  computerCommandCompleteRequestSchema,
  computerSourceCommandRequestSchema,
  computerState,
  decide,
  type ListedComputer,
  projectComputer,
  REMOTE_DEVICE_REPORT_INTERVAL_SECONDS,
  refusal,
  remoteDeviceDesktopReportSchema,
  remoteDeviceUpdateRequestSchema,
} from "@open-cowork/contract";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppEnv, ServerDeps } from "../deps.js";
import { type RunnerCaller, runnerCaller } from "../desktop-runners/tokens.js";
import { HttpError, readBody } from "../http/errors.js";
import {
  BEARER,
  ended,
  type Principal,
  requireUser,
} from "../http/principal.js";
import {
  accessOf,
  asComputer,
  policyFor,
  reportAccess,
  targetLive,
} from "./access.js";
import { computersEnabled } from "./enabled.js";
import { claim, complete, enqueue, follow, pendingFor } from "./queue.js";
import {
  type ComputerRow,
  computerOf,
  computerOfRunner,
  deviceView,
  disconnectComputer,
  ensureComputer,
  listComputers,
  removeComputer,
  renameComputer,
} from "./registry.js";

export type ComputerCaller = RunnerCaller & { computer: ComputerRow };

const COMPUTERS_OFF = "Computers aren't available on this server.";

/** The computer whose runner token this is; as a `target`, one that can run work. */
export async function computerCaller(
  deps: ServerDeps,
  c: Context<AppEnv>,
  need?: "target",
): Promise<ComputerCaller> {
  // Before the token: on a 401 the computer drops it, and on this it only pauses.
  if (!computersEnabled(deps))
    throw new HttpError(404, "feature_disabled", COMPUTERS_OFF);
  const bearer = BEARER.exec(c.req.header("authorization") ?? "")?.[1];
  const runner = bearer === undefined ? null : await runnerCaller(deps, bearer);
  // One kept only for a running automation is dead here, as an expired one is.
  if (runner === null || runner.heldOnly) throw ended("invalid_token");
  const unable = () => new HttpError(403, "runner_capability_required");
  if (
    need === "target" &&
    !runner.capabilities.includes(COMPUTER_SHELL_RUNNER_CAPABILITY)
  )
    throw unable();
  const computer = await computerOfRunner(deps, runner);
  // Linux with KVM sends the capability too, but D94 allows only Macs and `secretFolder` knows only their key folders. On this code the desktop keeps its token and waits.
  if (need === "target" && computer.platform !== "darwin") throw unable();
  return { ...runner, computer };
}

const body1MiB = bodyLimit({
  maxSize: 1024 * 1024,
  onError: () => {
    throw new HttpError(413, "payload_too_large");
  },
});

/** How long the caller lets us hold its request; none when it doesn't say. */
const waitMsOf = (c: Context<AppEnv>): number => {
  const text = c.req.query("waitMs") ?? "0";
  if (!/^\d{1,6}$/.test(text))
    throw new HttpError(400, "invalid_request", "waitMs is not valid");
  return Number(text);
};

const listed = (
  row: ComputerRow,
  computer: Computer,
  reach: ListedComputer["reach"],
): ListedComputer => ({
  ...computer,
  platform: row.platform,
  state: computerState(computer),
  lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
  access: null,
  reach,
});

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
    const { installId, machineKey, label, platform, appVersion } =
      await readBody(c, remoteDeviceDesktopReportSchema);
    const row = await ensureComputer(
      deps,
      { userId, runnerRef: installId },
      { label, platform, appVersion, sessionId, machineKey },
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
    const { userId } = desktop(c, COMPUTERS_OFF);
    const rows = await listComputers(deps, userId);
    return c.json({
      computers: rows.map((row) =>
        listed(
          row,
          projectComputer({
            ...deviceView(row, deps.now()),
            ownerMemberId: userId,
          }),
          // Work goes only from one computer's runner to another, never from a session.
          refusal("not_available_yet", row),
        ),
      ),
    });
  });

  // Only a member's own computer is a source (D94), so a cloud chat has none. With `computers` on, the desktop asks before it starts one.
  const unbound = { computerId: null, label: null, folder: null };
  app.get("/v1/cloud/chats/computers", user, (c) => c.json({ computers: [] }));

  app.get("/v1/cloud/chats/:sessionId/computer", user, (c) =>
    c.json({ ...unbound, revision: null }),
  );

  app.put("/v1/cloud/chats/:sessionId/computer", user, async (c) => {
    const { computerId } = await readBody(c, cloudChatSelectionSchema);
    if (computerId !== null) throw new HttpError(403, "computer_not_available");
    // The desktop refuses an empty revision after a choice.
    return c.json({ ...unbound, revision: "none" });
  });

  // Never served (D94): it gives a shell outside the sandbox. On any other 404 the agent is told to check native shells.
  app.all("/v1/computer-terminals/*", () => {
    throw new HttpError(
      404,
      "feature_disabled",
      "Computer terminals aren't available on this server.",
    );
  });

  app.put("/v1/computer-runners/access", body1MiB, async (c) => {
    const caller = await computerCaller(deps, c, "target");
    await reportAccess(
      deps,
      caller,
      await readBody(c, computerAccessReportSchema),
    );
    return c.json({ ok: true });
  });

  app.get("/v1/computer-runners/access", async (c) =>
    c.json(await accessOf(deps, await computerCaller(deps, c, "target"))),
  );

  app.get("/v1/computer-sources/computers", async (c) => {
    const { userId, computer } = await computerCaller(deps, c);
    const db = deps.db.kysely;
    const self = asComputer(computer, true);
    const rows = await listComputers(deps, userId);
    const computers = await Promise.all(
      rows.map(async (row) => {
        const target = asComputer(row, await targetLive(db, row, deps.now()));
        const policy = await policyFor(db, row);
        return listed(
          row,
          target,
          decide(self, target, { type: "list" }, policy),
        );
      }),
    );
    return c.json({ self, computers });
  });

  app.post(
    "/v1/computer-sources/computers/:id/commands",
    body1MiB,
    async (c) => {
      const caller = await computerCaller(deps, c);
      const request = await readBody(c, computerSourceCommandRequestSchema);
      return c.json(await enqueue(deps, caller, c.req.param("id"), request));
    },
  );

  app.get("/v1/computer-sources/commands/:id", async (c) => {
    const caller = await computerCaller(deps, c);
    return c.json(await follow(deps, caller, c.req.param("id"), waitMsOf(c)));
  });

  app.get("/v1/computer-runners/commands", async (c) => {
    const caller = await computerCaller(deps, c, "target");
    return c.json(await pendingFor(deps, caller, waitMsOf(c)));
  });

  app.post("/v1/computer-commands/:id/claim", async (c) => {
    const caller = await computerCaller(deps, c, "target");
    return c.json(await claim(deps, caller, c.req.param("id")));
  });

  app.post("/v1/computer-commands/:id/complete", body1MiB, async (c) => {
    const caller = await computerCaller(deps, c, "target");
    const body = await readBody(c, computerCommandCompleteRequestSchema);
    return c.json(await complete(deps, caller, c.req.param("id"), body));
  });

  return app;
}
