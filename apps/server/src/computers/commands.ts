import { EventEmitter } from "node:events";
import type { ComputerToolName } from "@open-cowork/contract";
import { appendAudit, type Db, sql, type Tx, withTx } from "@open-cowork/core";
import type { ServerDeps } from "../deps.js";

export const PICKUP_MS = 30_000;
export const RETENTION_MS = 15 * 60_000;
/** For the target's sandbox to start, on top of what the command itself may take. */
export const RUN_MARGIN_MS = 30_000;
/** How long past its deadline a claimed command may still report. */
export const LATE_GRACE_MS = 60_000;
export const SWEEP_MS = 30_000;
const RECHECK_MS = 5_000;

type Key = `target:${string}` | `command:${string}`;

// shortcut: in memory, one replica; a second replica's waiters fall back to the 5 s re-read. Move to LISTEN/NOTIFY before running two.
const bell = new EventEmitter().setMaxListeners(0);
let stopped = false;

/** Tells whoever waits for `key` to read again. */
export const wake = (key: Key): void => {
  bell.emit(key);
};

/** For the server's shutdown: ends every held request with what it has, and each that a request under way still opens. */
export const stopWaiting = (): void => {
  stopped = true;
  for (const key of bell.eventNames()) bell.emit(key);
};

/** What `read` answers once `enough` says so, or when `ms` are over. */
export async function hold<T>(
  key: Key,
  ms: number,
  read: () => Promise<T>,
  enough: (value: T) => boolean,
): Promise<T> {
  const until = performance.now() + ms;
  for (;;) {
    let ring = () => {};
    const rung = new Promise<void>((resolve) => {
      ring = resolve;
    });
    // Before the read, so nothing that happens during it is missed.
    bell.on(key, ring);
    let timer: NodeJS.Timeout | undefined;
    try {
      const value = await read();
      const left = until - performance.now();
      if (enough(value) || left <= 0 || stopped) return value;
      timer = setTimeout(ring, Math.min(left, RECHECK_MS));
      await rung;
    } finally {
      clearTimeout(timer);
      bell.off(key, ring);
    }
  }
}

export type Outcome = "done" | "failed" | "refused" | "expired" | "unknown";

type Finished = {
  id: string;
  userId: string;
  targetId: string;
  tool: ComputerToolName;
  createdAt: Date;
};
export const FINISHED = [
  "id",
  "user_id as userId",
  "target_id as targetId",
  "tool",
  "created_at as createdAt",
] as const;

/** A command that has ended, for `announce` once its transaction has committed. */
export type Ended = { command: Finished; outcome: Outcome; line: string };

/** Audits the end of a command, after every other write of its transaction. `detail` holds codes and counts only (D95). */
export async function auditFinished(
  t: Tx,
  command: Finished,
  outcome: Outcome,
  detail: {
    exitCode?: number;
    outputBytes?: number;
    errorCode?: string;
    refusalCode?: string;
  } = {},
): Promise<Ended> {
  const line = await appendAudit(t, {
    actorSub: command.userId,
    actorKind: "user",
    action: "computer_command.finished",
    targetType: "computer",
    targetId: command.targetId,
    after: { commandId: command.id, outcome, ...detail },
    result: "ok",
  });
  return { command, outcome, line };
}

/** Logs what ended and wakes its sources. */
export function announce(
  deps: Pick<ServerDeps, "log" | "now">,
  ended: readonly Ended[],
): void {
  for (const { command, outcome, line } of ended) {
    deps.log(line);
    deps.log(
      `computers: ${command.tool} ${command.userId} ${command.id} ${outcome} ${deps.now() - command.createdAt.getTime()}ms`,
    );
    wake(`command:${command.id}`);
  }
}

/** Ends the commands that `which` picks: unclaimed ones as `expired`, claimed ones as `unknown`, since they may have run. */
async function expire(
  t: Tx,
  now: Date,
  which: ReturnType<typeof sql<boolean>>,
  opts: { skipLocked?: boolean } = {},
): Promise<Ended[]> {
  const open = await t
    .selectFrom("app.computer_commands")
    .select("id")
    .where("status", "in", ["pending", "claimed"])
    .where(which)
    // Always in one order, so two of these never wait for each other.
    .orderBy("id")
    .forUpdate()
    .$if(opts.skipLocked === true, (q) => q.skipLocked())
    .execute();
  if (open.length === 0) return [];
  const rows = await t
    .updateTable("app.computer_commands")
    .set({ status: "expired", call_json: null, completed_at: now })
    .where(
      "id",
      "in",
      open.map((r) => r.id),
    )
    .returning([...FINISHED, "claimed_at as claimedAt"])
    .execute();
  const ended: Ended[] = [];
  for (const { claimedAt, ...command } of rows)
    ended.push(
      await auditFinished(
        t,
        command,
        claimedAt === null ? "expired" : "unknown",
      ),
    );
  return ended;
}

/** Ends what waits to go to or from a computer that is removed or disconnected. What it runs already can't be called back. */
export const expireCommandsOf = (
  t: Tx,
  computerId: string,
  now: Date,
): Promise<Ended[]> =>
  expire(
    t,
    now,
    sql<boolean>`status = 'pending' and (source_id = ${computerId} or target_id = ${computerId})`,
  );

/** Ends what this computer claimed and no longer runs: it asks for work only when it runs nothing, and reports a result once. */
export async function endDropped(
  deps: ServerDeps,
  computerId: string,
): Promise<void> {
  const mine = sql<boolean>`status = 'claimed' and target_id = ${computerId}`;
  // Nearly every poll finds none, and then opens no transaction.
  if (!(await any(deps.db.kysely, mine))) return;
  announce(
    deps,
    await withTx(deps.db, (t) => expire(t, new Date(deps.now()), mine)),
  );
}

const any = async (
  db: Db["kysely"],
  which: ReturnType<typeof sql<boolean>>,
): Promise<boolean> =>
  (await db
    .selectFrom("app.computer_commands")
    .select("id")
    .where(which)
    .limit(1)
    .executeTakeFirst()) !== undefined;

/** Ends commands nobody claimed or reported in time, and deletes the old ones. */
export async function sweepCommands(deps: ServerDeps): Promise<void> {
  const now = deps.now();
  const late = sql<boolean>`(status = 'pending' and pickup_deadline <= ${new Date(now)})
    or (status = 'claimed' and run_deadline <= ${new Date(now - LATE_GRACE_MS)})`;
  if (await any(deps.db.kysely, late))
    announce(
      deps,
      await withTx(deps.db, (t) =>
        // One being claimed or completed now is left to that.
        expire(t, new Date(now), sql<boolean>`(${late})`, { skipLocked: true }),
      ),
    );
  await deps.db.kysely
    .deleteFrom("app.computer_commands")
    .where("created_at", "<=", new Date(now - RETENTION_MS))
    .where("status", "not in", ["pending", "claimed"])
    .execute();
}
