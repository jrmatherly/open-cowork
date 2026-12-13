import type { ServerDeps } from "../deps.js";
import { tabOpen, workspaceActivity } from "./activity.js";
import type { WorkspaceKube } from "./kube.js";
import { admissionLock } from "./lock.js";
import {
  createWorkspaceService,
  lastActive,
  POLL_MS,
  type WorkspaceRow,
  type WorkspaceService,
} from "./service.js";

const EVICT_WAIT_MS = 60_000;
// A member who prompted minutes ago would lose their running processes.
const EVICT_FLOOR_MS = 10 * 60_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errName = (e: unknown) => (e instanceof Error ? e.name : "unknown");

/**
 * The real `admit` (pool.ts `begin()`): at `maxRunning` running workspaces, evict a Ready one
 * whose probe reads idle and whose last work is over 10 minutes old, tab-less before
 * tab-connected, idle longest first, and admit once its pod is gone. Called only under the
 * admission lock.
 */
function createAdmit(
  deps: ServerDeps,
  kube: WorkspaceKube,
  cfg: {
    maxRunning: number;
    trySuspend: (userId: string) => Promise<boolean>;
    pollMs: number;
  },
): (userId: string) => Promise<"ok" | "full"> {
  return async (userId) => {
    const rows = await deps.db.kysely
      .selectFrom("app.workspaces")
      .selectAll()
      .where("mode", "=", "running")
      .where("user_id", "!=", userId)
      .execute();
    const running = (
      await Promise.all(
        rows.map(async (row) => {
          try {
            const sb = await kube.getSandbox(row.sandbox_name);
            return sb?.mode === "Running" ? { row, ready: sb.ready } : null;
          } catch (e) {
            // Unread, it may still hold a pod: it takes a slot and is not evicted.
            deps.log(`error: workspace admit ${row.slug} ${errName(e)}`);
            return { row, ready: false };
          }
        }),
      )
    ).filter((r) => r !== null);
    if (running.length < cfg.maxRunning) return "ok";
    const floor = deps.now() - EVICT_FLOOR_MS;
    const candidates = running
      .filter((r) => r.ready && lastActive(r.row) <= floor)
      .map((r) => r.row)
      .sort((a, b) => lastActive(a) - lastActive(b));
    /** Probed one at a time: the first tab-less idle one ends the search. */
    async function* victims(): AsyncGenerator<WorkspaceRow> {
      const withTab: WorkspaceRow[] = [];
      for (const row of candidates) {
        const a = await workspaceActivity(deps, row);
        // An unknown answer may hide a busy pod.
        if (a.verdict !== "idle" || (a.lastWork ?? 0) > floor) continue;
        if (tabOpen(a)) withTab.push(row);
        else yield row;
      }
      yield* withTab;
    }
    for await (const victim of victims()) {
      try {
        // A held lock may be the victim's own start, waiting for this admission: suspending it would deadlock.
        if (!(await cfg.trySuspend(victim.user_id))) continue;
      } catch (e) {
        deps.log(`error: workspace evict ${victim.slug} ${errName(e)}`);
        continue;
      }
      for (let waited = 0; waited < EVICT_WAIT_MS; waited += cfg.pollMs) {
        // A failed read is "not gone yet": the victim is already suspended, so failing the launch frees nothing.
        const sb = await kube
          .getSandbox(victim.sandbox_name)
          .catch(() => undefined);
        if (sb === null || sb?.suspended) return "ok";
        await sleep(cfg.pollMs);
      }
      return "full";
    }
    return "full";
  };
}

/** The service with the real admission seams: one admission lock per instance, eviction through `trySuspend`. */
export function createWorkspaces(
  deps: ServerDeps,
  kube: WorkspaceKube,
  opts: { pollMs?: number } = {},
): WorkspaceService {
  const maxRunning = deps.config.workspaces?.maxRunning;
  if (maxRunning === undefined)
    throw new Error("workspaces need config.workspaces");
  const admit = createAdmit(deps, kube, {
    maxRunning,
    pollMs: opts.pollMs ?? POLL_MS,
    trySuspend: (userId) => svc.trySuspend(userId, "evict"),
  });
  const svc = createWorkspaceService(deps, kube, {
    admit,
    withAdmissionLock: admissionLock(deps.db),
    pollMs: opts.pollMs,
  });
  return svc;
}
