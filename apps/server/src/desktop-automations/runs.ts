import { randomBytes } from "node:crypto";
import { automationErrorSchema } from "@open-cowork/contract";
import { appendAudit, sql, type Tx, withTx } from "@open-cowork/core";
import { revisionId } from "../automations/member-view.js";
import type { AutomationRow } from "../automations/schema.js";
import type { Actor } from "../automations/service.js";
import type { ServerDeps } from "../deps.js";
import { listRunners, plainRef } from "../desktop-runners/registry.js";
import { holdToken, type RunnerCaller } from "../desktop-runners/tokens.js";
import { HttpError } from "../http/errors.js";
import { MAX_INT4 } from "../http/version-param.js";
import { OCW_DESKTOP_PROVIDER_ID } from "../models/offered.js";
import { clip } from "../remote-sessions/view.js";
import { desktopAutomationsOn } from "./enabled.js";
import { CANCELLED } from "./stop-runs.js";
import type { RunEvent, RunResult } from "./wire.js";

const RUNS = "app.desktop_automation_runs";
/** Hand-written, as server code never imports kysely. */
export type DesktopRunRow = {
  id: string;
  automation_id: string;
  runner_id: string | null;
  trigger: "scheduled" | "manual";
  scheduled_for: Date | null;
  status:
    | "queued"
    | "running"
    | "succeeded"
    | "failed"
    | "cancelled"
    | "skipped";
  revision_id: string;
  model_provider: string | null;
  model: string;
  model_variant: string | null;
  created_at: Date;
  expires_at: Date;
  started_at: Date | null;
  deadline_at: Date | null;
  last_beat_at: Date | null;
  cancel_requested_at: Date | null;
  finished_at: Date | null;
  session_id: string | null;
  workspace_id: string | null;
  result_summary: string | null;
  error_code: string | null;
  error_message: string | null;
  connection: unknown;
  input_tokens: number | null;
  output_tokens: number | null;
};

const MINUTE = 60_000;
/** The desktop's own limit is wall-clock time, so past this grace no run is still live. */
export const RUN_GRACE_MS = 5 * MINUTE;
/** A computer that beat this long ago is asleep or gone, so a cancel does not wait for it. */
export const SILENT_MS = MINUTE;
export const SCHEDULED_WAIT_MAX_MS = 24 * 60 * MINUTE;
export const MANUAL_WAIT_MS = 10 * MINUTE;
const MAX_TIMEOUT_MS = 60 * MINUTE;
/** So a completion whose answer was lost can be sent once more. */
const HOLD_AFTER_MS = MINUTE;
/** A computer seen this recently counts as connected; it asks for work every minute. */
export const SEEN_MS = 3 * MINUTE;
/** The client takes at most this many runs in one work answer. */
const WORK_MAX = 20;
const KEPT = 50;

const MISSED = {
  error_code: "runner_unavailable",
  error_message:
    "The computer this automation runs on didn't start it in time.",
};
const WORKSPACE_GONE =
  "The workspace this automation was made in is no longer on this computer. Create the automation again in another workspace.";
const LOST = {
  error_code: "lease_lost",
  error_message: "OpenWork stopped on that computer before the run finished.",
};
const CODES: ReadonlySet<string> = new Set(
  automationErrorSchema.shape.code.options,
);

const notFound = () => new HttpError(404, "run_not_found");

/**
 * Queues one run, or answers null: that occurrence has its run already, or one is open. An occurrence takes over a manual
 * run that still waits, or Run now on a sleeping Mac would swallow the next scheduled one.
 */
export async function enqueueRun(
  t: Tx,
  a: AutomationRow,
  by:
    | { trigger: "scheduled"; scheduledFor: Date; next: Date | null }
    | { trigger: "manual" },
  now: Date,
): Promise<DesktopRunRow | null> {
  const at = by.trigger === "scheduled" ? by.scheduledFor : null;
  const expires =
    at === null
      ? now.getTime() + MANUAL_WAIT_MS
      : Math.min(
          at.getTime() + SCHEDULED_WAIT_MAX_MS,
          (by.trigger === "scheduled" ? by.next?.getTime() : undefined) ??
            Number.POSITIVE_INFINITY,
        );
  const expires_at = new Date(expires);
  const late = expires <= now.getTime();
  if (at !== null && !late) {
    const taken = await t
      .updateTable(RUNS)
      .set({ trigger: "scheduled", scheduled_for: at, expires_at })
      .where("automation_id", "=", a.id)
      .where("status", "=", "queued")
      .where("trigger", "=", "manual")
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom(`${RUNS} as had`)
              .select("had.id")
              .where("had.automation_id", "=", a.id)
              .where("had.scheduled_for", "=", at),
          ),
        ),
      )
      .returningAll()
      .executeTakeFirst();
    if (taken !== undefined) return taken;
  }
  const run = await t
    .insertInto(RUNS)
    .values({
      id: `drun_${randomBytes(16).toString("hex")}`,
      automation_id: a.id,
      trigger: by.trigger,
      scheduled_for: at,
      revision_id: revisionId(a),
      model_provider: a.model_provider,
      model: a.model,
      model_variant: a.model_variant,
      created_at: now,
      expires_at,
      ...(late
        ? { status: "skipped" as const, finished_at: now, ...MISSED }
        : { status: "queued" as const }),
    })
    .onConflict((oc) => oc.doNothing())
    .returningAll()
    .executeTakeFirst();
  return run ?? null;
}

/** Twice the time between two readings of the app's list. */
const NOTICE_MS = 2 * MINUTE;

/**
 * The run that stands for an automation, of its runs newest first. The app tells of a missed or failed run only while it
 * is this one, and the next is queued as the wait of one ends. So it stands until the next has run for a little: back from
 * sleep, a computer takes that one before the app has read the list.
 */
export function latestOf(
  [first, second]: DesktopRunRow[],
  now: number,
): DesktopRunRow | undefined {
  const justBegun =
    first?.trigger === "scheduled" &&
    (first.status === "queued" ||
      (first.status === "running" &&
        (first.started_at?.getTime() ?? 0) > now - NOTICE_MS));
  return justBegun &&
    (second?.status === "skipped" || second?.status === "failed")
    ? second
    : first;
}

/** That run of each of a member's automations, by automation id. */
export async function latestRuns(
  deps: Pick<ServerDeps, "db" | "now">,
  userId: string,
): Promise<Map<string, DesktopRunRow>> {
  const rows = await deps.db.kysely
    .selectFrom((eb) =>
      eb
        .selectFrom(`${RUNS} as d`)
        .innerJoin("app.automations as a", "a.id", "d.automation_id")
        .selectAll("d")
        .select(
          sql<number>`row_number() over (partition by d.automation_id order by d.created_at desc, d.id desc)::int`.as(
            "nth",
          ),
        )
        .where("a.user_id", "=", userId)
        .as("r"),
    )
    .selectAll()
    .where("nth", "<=", 2)
    .orderBy("nth")
    .execute();
  const latest = new Map<string, DesktopRunRow>();
  for (const [id, runs] of Map.groupBy(rows, (r) => r.automation_id)) {
    const run = latestOf(runs, deps.now());
    if (run !== undefined) latest.set(id, run);
  }
  return latest;
}

/** An automation's kept runs, newest first. */
export const runsOf = (
  deps: Pick<ServerDeps, "db">,
  automationId: string,
): Promise<DesktopRunRow[]> =>
  deps.db.kysely
    .selectFrom(RUNS)
    .selectAll()
    .where("automation_id", "=", automationId)
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .execute();

export async function runById(
  deps: Pick<ServerDeps, "db">,
  id: string,
): Promise<DesktopRunRow> {
  const run = await deps.db.kysely
    .selectFrom(RUNS)
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst();
  if (run === undefined) throw new HttpError(404, "not_found");
  return run;
}

/** Whether this computer takes runs at all: a desktop connected for sessions only does not. */
const takesRuns = (deps: ServerDeps, r: RunnerCaller) =>
  desktopAutomationsOn(deps) &&
  !r.capabilities.includes("remote_session_only_v1");

/** The queued runs `r` may claim. The desktop polls again at once after a refused claim, so work and claim share this. */
const claimable = (db: Tx, deps: ServerDeps, r: RunnerCaller) =>
  db
    .selectFrom(`${RUNS} as d`)
    .innerJoin("app.automations as a", "a.id", "d.automation_id")
    .where("d.status", "=", "queued")
    .where("d.expires_at", ">", new Date(deps.now()))
    .where("a.user_id", "=", r.userId)
    .where("a.runner_ref", "=", plainRef(deps, r.runnerRef))
    .where("a.execution_target", "=", "desktop")
    .where("a.archived_at", "is", null)
    .where("a.status", "=", "ok");

export async function workOf(
  deps: ServerDeps,
  r: RunnerCaller,
): Promise<
  { runId: string; executionTarget: "desktop"; workspaceId?: string }[]
> {
  if (r.heldOnly || !takesRuns(deps, r)) return [];
  const rows = await claimable(deps.db.kysely as unknown as Tx, deps, r)
    .select(["d.id", "a.workspace_id"])
    .orderBy("d.created_at")
    .orderBy("d.id")
    .limit(WORK_MAX)
    .execute();
  return rows.map(({ id, workspace_id }) => ({
    runId: id,
    executionTarget: "desktop",
    ...(workspace_id === null ? {} : { workspaceId: workspace_id }),
  }));
}

/** Gives a run to the computer, once, as its automation is now, and keeps its token until the run's deadline (D91 as amended). */
export async function claimRun(deps: ServerDeps, r: RunnerCaller, id: string) {
  if (r.heldOnly) throw new HttpError(409, "token_superseded");
  const now = deps.now();
  const { assignment, line } = await withTx(deps.db, async (t) => {
    // Under the run's row lock, so of two claims, or a claim and a cancel, the later one finds it no longer queued.
    const a = takesRuns(deps, r)
      ? await claimable(t, deps, r)
          .where("d.id", "=", id)
          .selectAll("a")
          .forUpdate("d")
          .executeTakeFirst()
      : undefined;
    if (a === undefined) {
      const known = await t
        .selectFrom(`${RUNS} as d`)
        .innerJoin("app.automations as a", "a.id", "d.automation_id")
        .select("d.id")
        .where("d.id", "=", id)
        .where("a.user_id", "=", r.userId)
        .where("a.runner_ref", "=", plainRef(deps, r.runnerRef))
        .executeTakeFirst();
      throw known === undefined
        ? notFound()
        : new HttpError(409, "run_claimed");
    }
    const timeoutMs = Math.min(
      a.active_deadline_seconds * 1000,
      MAX_TIMEOUT_MS,
    );
    const deadline = new Date(now + timeoutMs + RUN_GRACE_MS);
    await t
      .updateTable(RUNS)
      .set({
        status: "running",
        runner_id: r.runnerId,
        started_at: new Date(now),
        last_beat_at: new Date(now),
        deadline_at: deadline,
        revision_id: revisionId(a),
        model_provider: a.model_provider,
        model: a.model,
        model_variant: a.model_variant,
      })
      .where("id", "=", id)
      .execute();
    await holdToken(t, r.tokenSha256, deadline);
    const line = await appendAudit(t, {
      actorSub: r.userId,
      actorKind: "user",
      action: "desktop_automation.claim",
      targetType: "automation",
      targetId: a.id,
      after: { runId: id, runnerId: r.runnerId },
      result: "ok",
    });
    return {
      line,
      assignment: {
        executionTarget: "desktop" as const,
        runId: id,
        automationId: a.id,
        automationName: clip(a.title ?? a.name, 120),
        instructions: a.prompt,
        model: {
          providerId: a.model_provider ?? OCW_DESKTOP_PROVIDER_ID,
          modelId: a.model,
          variant: a.model_variant,
        },
        timeoutMs,
        leaseExpiresAt: deadline.getTime(),
        attempt: 1,
        workspaceId: a.workspace_id,
      },
    };
  });
  deps.log(line);
  return assignment;
}

/** 404 unless this computer holds the run or held it. */
async function requireHeld(
  deps: ServerDeps,
  r: RunnerCaller,
  id: string,
): Promise<void> {
  const held = await deps.db.kysely
    .selectFrom(RUNS)
    .select("id")
    .where("id", "=", id)
    .where("runner_id", "=", r.runnerId)
    .executeTakeFirst();
  if (held === undefined) throw notFound();
}

export async function heartbeatRun(
  deps: ServerDeps,
  r: RunnerCaller,
  id: string,
  attempt: number,
) {
  const now = new Date(deps.now());
  const run =
    attempt === 1
      ? await deps.db.kysely
          .updateTable(RUNS)
          .set({ last_beat_at: now })
          .where("id", "=", id)
          .where("runner_id", "=", r.runnerId)
          .where("status", "=", "running")
          .where("deadline_at", ">", now)
          .returning(["deadline_at", "cancel_requested_at"])
          .executeTakeFirst()
      : undefined;
  if (run === undefined) {
    await requireHeld(deps, r, id);
    throw new HttpError(409, "runner_lease_lost");
  }
  return {
    attempt,
    leaseValid: true as const,
    cancelRequested: run.cancel_requested_at !== null,
    leaseExpiresAt: (run.deadline_at as Date).getTime(),
  };
}

/** Takes any event, because a refused one fails the run. Only the one the page builds its Reconnect button from is kept. */
export async function recordEvent(
  deps: ServerDeps,
  r: RunnerCaller,
  id: string,
  event: RunEvent,
): Promise<void> {
  await requireHeld(deps, r, id);
  if (
    event?.type !== "warning" ||
    event.payload.code !== "connection_action_required"
  )
    return;
  const { connectionId, connectionName, state } = event.payload;
  await deps.db.kysely
    .updateTable(RUNS)
    .set({
      connection: JSON.stringify({
        code: "connection_action_required",
        connectionId: clip(connectionId, 240),
        connectionName: clip(connectionName, 240),
        state: clip(state, 240),
      }),
    })
    .where("id", "=", id)
    .where("runner_id", "=", r.runnerId)
    .where("status", "=", "running")
    .execute();
}

const count = (n: unknown) =>
  typeof n === "number" && Number.isInteger(n) && n >= 0
    ? Math.min(n, MAX_INT4)
    : null;

function outcome({ status, error }: RunResult) {
  if (status === "succeeded")
    return { status, error_code: null, error_message: null };
  // The desktop's own words here are of whatever local request was cut off.
  if (status === "cancelled") return CANCELLED;
  return {
    status,
    error_code:
      error?.code != null && CODES.has(error.code)
        ? error.code
        : "execution_failed",
    error_message:
      clip(error?.message, 2_000).trim() || "The run failed on that computer.",
  };
}

/** The computer's result. After the run's end it changes nothing, and does not extend the hold on the token. */
export async function completeRun(
  deps: ServerDeps,
  r: RunnerCaller,
  id: string,
  result: RunResult,
): Promise<void> {
  const now = deps.now();
  const ended = await withTx(deps.db, async (t) => {
    const run = await t
      .updateTable(RUNS)
      .set({
        ...outcome(result),
        finished_at: new Date(now),
        session_id: clip(result.sessionId, 240).trim() || null,
        workspace_id: clip(result.workspaceId, 240).trim() || null,
        result_summary: clip(result.resultSummary, 20_000) || null,
        input_tokens: count(result.usage.inputTokens),
        output_tokens: count(result.usage.outputTokens),
      })
      .where("id", "=", id)
      .where("runner_id", "=", r.runnerId)
      .where("status", "=", "running")
      .returning("id")
      .executeTakeFirst();
    if (run === undefined) return false;
    await holdToken(t, r.tokenSha256, new Date(now + HOLD_AFTER_MS));
    return true;
  });
  if (!ended) await requireHeld(deps, r, id);
}

/** Ends a running run without a result: cancelled when that was asked, else failed as interrupted. */
const interrupted = (now: Date) => {
  const either = (cancelled: string, lost: string) =>
    sql<string>`case when cancel_requested_at is null then ${lost} else ${cancelled} end`;
  return {
    status: either(CANCELLED.status, "failed") as never,
    error_code: either(CANCELLED.error_code, LOST.error_code),
    error_message: either(CANCELLED.error_message, LOST.error_message),
    finished_at: now,
  };
};

/** The desktop asks for work only when no run is active, so its question ends the run it held. `arrivedAt` is from before the token check: a claim made meanwhile stands. */
export async function settleHeldBy(
  deps: ServerDeps,
  r: RunnerCaller,
  arrivedAt: Date,
): Promise<void> {
  const now = deps.now();
  const ended = await deps.db.kysely
    .updateTable(RUNS)
    .set(interrupted(new Date(now)))
    .where("runner_id", "=", r.runnerId)
    .where("status", "=", "running")
    .where("started_at", "<", arrivedAt)
    .executeTakeFirst();
  // Its token was kept for that run only.
  if (ended.numUpdatedRows > 0n)
    await holdToken(deps.db, r.tokenSha256, new Date(now + HOLD_AFTER_MS));
}

/** Cancels a waiting run, or one whose computer went silent, at once; asks a live computer to stop. A finished run stays as it is. */
export async function cancelDesktopRun(
  deps: ServerDeps,
  actor: Actor,
  id: string,
): Promise<DesktopRunRow> {
  const now = new Date(deps.now());
  const { run, line } = await withTx(deps.db, async (t) => {
    const run = await t
      .selectFrom(`${RUNS} as d`)
      .innerJoin("app.automations as a", "a.id", "d.automation_id")
      .selectAll("d")
      .where("d.id", "=", id)
      .where("a.user_id", "=", actor.userId)
      .forUpdate("d")
      .executeTakeFirst();
    if (run === undefined) throw new HttpError(404, "not_found");
    const running = run.status === "running";
    if (!running && run.status !== "queued") return { run, line: null };
    const silent =
      (run.last_beat_at?.getTime() ?? 0) <= now.getTime() - SILENT_MS;
    if (running && !silent && run.cancel_requested_at !== null)
      return { run, line: null };
    const next = await t
      .updateTable(RUNS)
      .set(
        running && !silent
          ? { cancel_requested_at: now }
          : { ...CANCELLED, finished_at: now },
      )
      .where("id", "=", id)
      .returningAll()
      .executeTakeFirstOrThrow();
    const line = await appendAudit(t, {
      actorSub: actor.userId,
      actorKind: "user",
      action: "automation.run_cancel",
      targetType: "automation",
      targetId: run.automation_id,
      after: { runId: id },
      ip: actor.ip,
      result: "ok",
    });
    return { run: next, line };
  });
  if (line !== null) deps.log(line);
  return run;
}

/** Whether the computer was here just now and no longer has the workspace the automation needs. The desktop passes over such a run without a word. */
async function workspaceGone(
  deps: ServerDeps,
  a: Pick<AutomationRow, "user_id" | "runner_ref" | "workspace_id">,
): Promise<boolean> {
  if (a.workspace_id === null) return false;
  const runner = (await listRunners(deps, a.user_id)).find(
    (r) => plainRef(deps, r.runner_ref) === a.runner_ref,
  );
  if (
    runner === undefined ||
    runner.last_seen_at.getTime() < deps.now() - SEEN_MS
  )
    return false;
  const { workspaces } = (runner.inventory ?? {}) as {
    workspaces?: { workspaceId: string }[];
  };
  return (
    workspaces !== undefined &&
    !workspaces.some((w) => w.workspaceId === a.workspace_id)
  );
}

/** Ends what waited too long, what passed its deadline, lost its runner or stayed silent after a cancel, and drops old runs. Says how many rows it changed. */
export async function settleRuns(
  deps: ServerDeps,
  now = new Date(deps.now()),
): Promise<number> {
  const db = deps.db.kysely;
  let n = 0;
  const expired = await db
    .selectFrom(`${RUNS} as d`)
    .innerJoin("app.automations as a", "a.id", "d.automation_id")
    .select(["d.id", "a.user_id", "a.runner_ref", "a.workspace_id"])
    .where("d.status", "=", "queued")
    .where("d.expires_at", "<=", now)
    .execute();
  for (const e of expired) {
    const r = await db
      .updateTable(RUNS)
      .set({
        status: "skipped",
        finished_at: now,
        ...MISSED,
        ...((await workspaceGone(deps, e))
          ? { error_message: WORKSPACE_GONE }
          : {}),
      })
      .where("id", "=", e.id)
      .where("status", "=", "queued")
      .where("expires_at", "<=", now)
      .executeTakeFirst();
    n += Number(r.numUpdatedRows);
  }
  const ended = await db
    .updateTable(RUNS)
    .set(interrupted(now))
    .where("status", "=", "running")
    .where((eb) =>
      eb.or([
        eb("deadline_at", "<=", now),
        eb("runner_id", "is", null),
        eb(
          "runner_id",
          "in",
          eb
            .selectFrom("app.desktop_runners")
            .select("id")
            .where("revoked_at", "is not", null),
        ),
        eb.and([
          eb("cancel_requested_at", "is not", null),
          eb("last_beat_at", "<=", new Date(now.getTime() - SILENT_MS)),
        ]),
      ]),
    )
    .executeTakeFirst();
  const dropped = await sql`
    delete from app.desktop_automation_runs where id in (
      select id from (
        select id, row_number() over (partition by automation_id order by created_at desc, id desc) as n
        from app.desktop_automation_runs where finished_at is not null) as finished
      where n > ${KEPT})`.execute(db);
  return (
    n + Number(ended.numUpdatedRows) + Number(dropped.numAffectedRows ?? 0)
  );
}
