import type { ServerDeps } from "../deps.js";
import { accessOf } from "../identity/access.js";
import { revokeWorkloadTokens } from "../mcp/tokens.js";
import {
  type Activity,
  tabOpen,
  UNKNOWN,
  workspaceActivity,
} from "./activity.js";
import type { WorkspaceKube } from "./kube.js";
import { withUserLock } from "./lock.js";
import { renderRoute } from "./render.js";
import {
  lastActive,
  startedAt,
  type WorkspaceRow,
  type WorkspaceService,
  workspaceHealthy,
  workspaceInput,
  workspaceRow,
} from "./service.js";

const MIN = 60_000;
const START_TIMEOUT_MS = 10 * MIN;
// watchReady's window: a younger start has its own watcher, and a pod cycled moments ago may still look Ready.
const FLIP_AFTER_MS = 180_000;
const CYCLE_IF_IDLE_MS = 12 * 60 * MIN;
const CYCLE_ALWAYS_MS = 60 * MIN;
// Each failed cycle mints a token it cannot take back (the pod may already read it).
const CYCLE_RETRY_MS = 15 * MIN;

const errName = (e: unknown) => (e instanceof Error ? e.name : "unknown");

/** P2's `accessRevoked` handler: the workspace stops and loses its route, policy and tokens; the volume stays. */
export function revokeOnAccessEnd(
  svc: WorkspaceService,
): (userId: string) => Promise<void> {
  return async function revokeWorkspaceOnAccessEnd(userId) {
    await svc.remove(userId, { purge: false, reason: "revoke" });
  };
}

export function createReaper(
  deps: ServerDeps,
  svc: WorkspaceService,
  kube: WorkspaceKube,
  cfg: { tickMs: number },
): { tick(): Promise<void>; stop(): Promise<void> } {
  const { db, config, log } = deps;
  const revoke = revokeOnAccessEnd(svc);
  let booted = false;
  let ticking: Promise<void> | undefined;
  // shortcut: in memory, per replica; a restart or a second replica retries sooner. Move to the row before running more than one.
  const cycleRetryAt = new Map<string, number>();

  const rowOf = (userId: string) => workspaceRow(db, userId);

  /** A start the controller made Ready after its watcher was lost to a restart or gave up. */
  async function flipForward(row: WorkspaceRow): Promise<void> {
    if (!(await workspaceHealthy(deps, row.slug))) return;
    await withUserLock(row.user_id, async () => {
      // A start, cycle or suspend since the tick's read changed the token or the mode.
      const now = await rowOf(row.user_id);
      if (
        now?.mode !== "running" ||
        now.token_expires_at?.getTime() !== row.token_expires_at?.getTime()
      ) {
        return;
      }
      const sb = await kube.getSandbox(row.sandbox_name);
      if (
        sb?.mode === "Running" &&
        sb.ready &&
        (await kube.getRouteBackend(row.slug)) === "launcher"
      ) {
        await kube.apply(
          renderRoute(workspaceInput(config, row.user_id), "sandbox"),
        );
      }
    });
  }

  /** setMode Running was accepted but the row write failed: no one counts or idles this pod. */
  async function stopStray(row: WorkspaceRow): Promise<void> {
    if ((await kube.getSandbox(row.sandbox_name))?.mode !== "Running") return;
    await withUserLock(row.user_id, async () => {
      const now = await rowOf(row.user_id);
      const sb = await kube.getSandbox(row.sandbox_name);
      if (now?.mode !== "suspended" || sb?.mode !== "Running") return;
      // Before the stop, so a failure of either is retried next tick; the row already disowns this pod.
      await revokeWorkloadTokens(
        db,
        { kind: "workspace", subjectRef: row.user_id },
        new Date(deps.now()),
      );
      await kube.setMode(row.sandbox_name, "Suspended");
      log(`workspace ${row.slug} stopped: its row was suspended`);
    });
  }

  async function reap(listed: WorkspaceRow, grace: boolean): Promise<void> {
    const userId = listed.user_id;
    // Earlier rows of this tick took time; this one may have changed since the list.
    const row = await rowOf(userId);
    if (row === undefined) return;
    // The next run starts on a fresh token.
    if (row.mode !== "running") cycleRetryAt.delete(userId);
    if ((await accessOf(db, config, userId))?.isMember !== true) {
      if (
        row.mcp_token_id !== null ||
        (await kube.getRouteBackend(row.slug)) !== null
      ) {
        await revoke(userId);
      }
      if (row.mode === "suspended") await stopStray(row);
      return;
    }
    if (row.mode === "suspended") return stopStray(row);
    if (row.mode !== "running") return;
    const now = deps.now();
    const started = startedAt(row);
    const age =
      started === null ? Number.POSITIVE_INFINITY : now - started.getTime();
    const sb = await kube.getSandbox(row.sandbox_name);
    const ready = sb?.mode === "Running" && sb.ready;
    const backend = await kube.getRouteBackend(row.slug);
    if (backend === "launcher" && ready && age > FLIP_AFTER_MS) {
      await flipForward(row);
    }
    if (!ready && backend !== "sandbox") {
      if (age > START_TIMEOUT_MS) {
        await svc.suspend(userId, "start-timeout", row);
      }
      return;
    }
    // A pod that was Ready and is not now (a crash) is judged on its last activity alone.
    let activity: Activity = UNKNOWN;
    if (grace) activity = { ...UNKNOWN, verdict: "busy" };
    else if (ready) activity = await workspaceActivity(deps, row);
    const left =
      (row.token_expires_at?.getTime() ?? Number.POSITIVE_INFINITY) - now;
    // A stale key is cycled even while busy: its key is revoked, so the pod fails its model calls anyway.
    const reason =
      left < CYCLE_ALWAYS_MS ||
      (left < CYCLE_IF_IDLE_MS && activity.verdict !== "busy")
        ? "token-age"
        : svc.keyStale(userId)
          ? "key-rotated"
          : null;
    if (reason !== null && (cycleRetryAt.get(userId) ?? 0) <= now) {
      try {
        await svc.cycle(userId, reason);
        cycleRetryAt.delete(userId);
        return;
      } catch (e) {
        cycleRetryAt.set(userId, now + CYCLE_RETRY_MS);
        // Still judged for idle below, so a cycle that keeps failing cannot hold the pod up.
        log(`error: workspace cycle ${row.slug} ${errName(e)}`);
      }
    }
    const busy = activity.verdict === "busy";
    // Clamped to now: a pod clock ahead of ours must not buy idle time.
    const seen = Math.min(
      now,
      Math.max(lastActive(row), activity.lastWork ?? 0, busy ? now : 0),
    );
    if (seen > lastActive(row)) {
      await db.kysely
        .updateTable("app.workspaces")
        .set({ last_active_at: new Date(seen) })
        .where("user_id", "=", userId)
        .execute();
    }
    if (busy) return;
    const factor = Math.max(
      activity.verdict === "unknown" ? 3 : 1,
      tabOpen(activity) ? 4 : 1,
    );
    if (now - seen >= row.idle_minutes * MIN * factor) {
      await svc.suspend(userId, "idle", row);
    }
  }

  async function runTick(): Promise<void> {
    // After a restart nothing is known about activity, so every running workspace starts active.
    const grace = !booted;
    booted = true;
    try {
      const rows = await db.kysely
        .selectFrom("app.workspaces")
        .selectAll()
        .execute();
      for (const row of rows) {
        await reap(row, grace).catch((e: unknown) =>
          log(`error: workspace reaper ${row.slug} ${errName(e)}`),
        );
      }
    } catch (e) {
      log(`error: workspace reaper ${errName(e)}`);
    }
  }

  /** While a tick runs, another is not started; the caller gets the one under way. */
  function tick(): Promise<void> {
    if (ticking !== undefined) return ticking;
    ticking = runTick().finally(() => {
      ticking = undefined;
    });
    return ticking;
  }

  const timer = setInterval(() => void tick(), cfg.tickMs);
  timer.unref();
  // The first tick at boot, with its grace, rather than a full interval later.
  void tick();
  return {
    tick,
    /** Resolves once the tick under way, if any, has finished. */
    stop: () => {
      clearInterval(timer);
      return ticking ?? Promise.resolve();
    },
  };
}
