import { appendAudit, withTx } from "@open-cowork/core";
import { type AutomationRow, nextRunAt } from "../automations/schema.js";
import {
  type Actor,
  alreadyRunning,
  archived,
  changed,
  notRunnable,
} from "../automations/service.js";
import type { ServerDeps } from "../deps.js";
import { runnerHub } from "../desktop-runners/hub.js";
import { listRunners, plainRef } from "../desktop-runners/registry.js";
import { HttpError } from "../http/errors.js";
import { desktopAutomationsOn } from "./enabled.js";
import { type DesktopRunRow, enqueueRun, settleRuns } from "./runs.js";
import { CANCELLED } from "./stop-runs.js";

export const PASS_MS = 15_000;

/** Tells the automation's computer to read its work now. It has more than one runner after signing in twice. */
async function wake(
  deps: ServerDeps,
  a: Pick<AutomationRow, "user_id" | "runner_ref">,
): Promise<void> {
  for (const r of await listRunners(deps, a.user_id))
    if (plainRef(deps, r.runner_ref) === a.runner_ref) runnerHub.notify(r.id);
}

/** Null where cron-parser finds no next time and throws, as it does the day before the April clock change of Australia/Lord_Howe. */
function nextOrNull(a: AutomationRow, at: Date): Date | null {
  try {
    return nextRunAt(a.cron, a.tz, at);
  } catch {
    return null;
  }
}

/** The newest time that has come since `due`, and the first one still ahead. */
function occurrences(a: AutomationRow, due: Date, now: Date) {
  let latest = due;
  let next = nextOrNull(a, due);
  while (next !== null && next <= now) {
    latest = next;
    next = nextOrNull(a, next);
  }
  // From now when no time follows, or the row would stay stuck on that one time for ever. A zone that never works throws here.
  // shortcut: each failed search holds the server about 3 s, on every pass of that one day for a row in that zone; remember the failure if anyone uses it.
  return { latest, next: next ?? nextRunAt(a.cron, a.tz, now) };
}

/** Queues a run for each desktop automation whose time has come, after downtime for the newest occurrence only. Says how many rows were due. */
export async function scheduleDue(
  deps: ServerDeps,
  now = new Date(deps.now()),
): Promise<number> {
  const due = await deps.db.kysely
    .selectFrom("app.automations")
    .select("id")
    .where("execution_target", "=", "desktop")
    .where("enabled", "=", true)
    .where("archived_at", "is", null)
    .where("next_due_at", "<=", now)
    .orderBy("next_due_at")
    .execute();
  for (const { id } of due) {
    try {
      const a = await withTx(deps.db, async (t) => {
        const a = await t
          .selectFrom("app.automations")
          .selectAll()
          .where("id", "=", id)
          .where("execution_target", "=", "desktop")
          .where("enabled", "=", true)
          .where("archived_at", "is", null)
          .where("next_due_at", "<=", now)
          .forUpdate()
          .skipLocked()
          .executeTakeFirst();
        if (a === undefined) return null;
        const { latest, next } = occurrences(a, a.next_due_at as Date, now);
        await t
          .updateTable("app.automations")
          .set({ next_due_at: next })
          .where("id", "=", id)
          .execute();
        if (a.status !== "ok") return null;
        const by = {
          trigger: "scheduled",
          scheduledFor: latest,
          next,
        } as const;
        const run = await enqueueRun(t, a, by, now);
        return run?.status === "queued" ? a : null;
      });
      if (a !== null) await wake(deps, a);
    } catch (e) {
      deps.log(
        `error: desktop-automations schedule ${id} ${e instanceof Error ? e.name : "error"}`,
      );
    }
  }
  return due.length;
}

/** Settling first, so a run whose wait is over makes room for the next. With the switch off, what is open still ends. */
export async function desktopAutomationPass(deps: ServerDeps): Promise<number> {
  // One time for both, or a time that comes between them finds the last run still open and is dropped.
  const now = new Date(deps.now());
  const settled = await settleRuns(deps, now);
  return (
    settled + (desktopAutomationsOn(deps) ? await scheduleDue(deps, now) : 0)
  );
}

/** Run now, for the automation's own computer: the caller has checked that with `requireOwnComputer(a)`. */
export async function runOnComputer(
  deps: ServerDeps,
  actor: Actor,
  a: Pick<AutomationRow, "id" | "runner_ref">,
): Promise<DesktopRunRow> {
  const now = new Date(deps.now());
  const { row, run, line } = await withTx(deps.db, async (t) => {
    const row = await t
      .selectFrom("app.automations")
      .selectAll()
      .where("id", "=", a.id)
      .forUpdate()
      .executeTakeFirst();
    if (row === undefined) throw new HttpError(404, "not_found");
    if (row.execution_target !== "desktop" || row.runner_ref !== a.runner_ref)
      throw changed();
    if (row.archived_at !== null) throw archived();
    if (row.status !== "ok") throw notRunnable(row.status);
    const run = await enqueueRun(t, row, { trigger: "manual" }, now);
    if (run === null) throw alreadyRunning();
    const line = await appendAudit(t, {
      actorSub: actor.userId,
      actorKind: "user",
      action: "automation.run",
      targetType: "automation",
      targetId: row.id,
      after: { runId: run.id },
      ip: actor.ip,
      result: "ok",
    });
    return { row, run, line };
  });
  deps.log(line);
  await wake(deps, row);
  return run;
}

/** An `accessRevoked` handler. A running run ends with its runner, whose token is refused from now on. */
export const endRunsOnAccessEnd = (deps: Pick<ServerDeps, "db" | "now">) =>
  async function endRunsOnAccessEnd(userId: string): Promise<void> {
    await deps.db.kysely
      .updateTable("app.desktop_automation_runs")
      .set({ ...CANCELLED, finished_at: new Date(deps.now()) })
      .where("status", "=", "queued")
      .where("automation_id", "in", (eb) =>
        eb
          .selectFrom("app.automations")
          .select("id")
          .where("user_id", "=", userId),
      )
      .execute();
  };
