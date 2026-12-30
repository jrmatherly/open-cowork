import { createHash } from "node:crypto";
import {
  type ComputerCommandAssignment,
  type ComputerCommandCompleteRequest,
  type ComputerExecution,
  type ComputerRefusalCode,
  type ComputerToolCall,
  computerActionForToolCall,
  decide,
  notPickedUpMessage,
  offlineMessage,
  refusal,
} from "@open-cowork/contract";
import { appendAudit, sql, withTx } from "@open-cowork/core";
import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { slidingWindow } from "../http/rate-limit.js";
import { isUuid } from "../http/uuid.js";
import {
  asComputer,
  policyFor,
  secretFolder,
  targetLive,
  usableGrant,
} from "./access.js";
import {
  announce,
  auditFinished,
  type Ended,
  endDropped,
  FINISHED,
  hold,
  PICKUP_MS,
  RUN_MARGIN_MS,
  wake,
} from "./commands.js";
import { type ComputerRow, listComputers } from "./registry.js";
import type { ComputerCaller } from "./routes.js";

const SHELL_RUN_MS = 120_000;
const FILE_RUN_MS = 60_000;
export const PENDING_PER_TARGET = 5;
const PER_MINUTE = 60;
export const PER_DAY = 3_000;
const POLL_MAX_MS = 25_000;
const FOLLOW_MAX_MS = 20_000;

// shortcut: in memory, per replica; two replicas allow twice the rate. Count from a table before running a second replica.
const limiters = new WeakMap<
  () => number,
  { minute: (key: string) => number; day: (key: string) => number }
>();
export const limitersFor = (now: () => number) => {
  let l = limiters.get(now);
  if (l === undefined) {
    l = {
      minute: slidingWindow(now, PER_MINUTE, 60_000),
      day: slidingWindow(now, PER_DAY, 86_400_000),
    };
    limiters.set(now, l);
  }
  return l;
};

const notFound = () => new HttpError(404, "command_not_found");
const gone = () => new HttpError(409, "command_claimed");

const seen = (row: { lastSeenAt: Date | null }): string | null =>
  row.lastSeenAt?.toISOString() ?? null;

const refused = (
  code: ComputerRefusalCode,
  target: { label: string },
  message?: string,
): ComputerExecution => {
  const { outcome: _, ...fields } = refusal(code, target);
  return {
    state: "refused",
    ...fields,
    ...(message !== undefined && { message }),
  };
};

const secretMessage = (label: string, folder: string): string =>
  `${label} shares a folder that holds keys or passwords (${folder}). Stop sharing it in Settings > Devices on that Mac, then try again. Nothing ran.`;

/** The latest moment the target may still finish: the source waits no longer. */
const lastFinish = (createdAt: number, budget: number): string =>
  new Date(createdAt + PICKUP_MS + budget + RUN_MARGIN_MS).toISOString();

/**
 * Queues `call` for another of the member's computers. A limit answers `offline`, not 429: only that makes the source
 * show our text to the agent.
 */
export async function enqueue(
  deps: ServerDeps,
  caller: ComputerCaller,
  targetId: string,
  { call, waitMs }: { call: ComputerToolCall; waitMs: number },
): Promise<ComputerExecution> {
  const { userId, computer: source } = caller;
  const target = (await listComputers(deps, userId)).find(
    (r) => r.id === targetId,
  );
  if (target === undefined) throw new HttpError(404, "computer_not_found");
  if (target.id === source.id)
    return {
      state: "unsupported",
      message: "Use this chat's own tools to work on this computer.",
    };
  const db = deps.db.kysely;
  const decision = decide(
    asComputer(source, true),
    asComputer(target, true),
    computerActionForToolCall(call),
    await policyFor(db, target),
  );
  if (decision.outcome === "refuse") {
    const { outcome: _, ...fields } = decision;
    return { state: "refused", ...fields };
  }
  const secret = secretFolder(decision.scope?.folders ?? []);
  if (secret !== null)
    return refused(
      "computer_not_allowed",
      target,
      secretMessage(target.label, secret),
    );
  const offline = (message: string): ComputerExecution => ({
    state: "offline",
    message,
    retryable: true,
    lastSeenAt: seen(target),
  });
  const away = () =>
    offline(offlineMessage(target.label, seen(target), deps.now()));
  if (!(await targetLive(db, target, deps.now()))) return away();
  const limit = limitersFor(deps.now);
  if (limit.minute(userId) > 0)
    return offline(
      "Too many commands in the last minute. Wait a minute and try again. Nothing ran.",
    );
  if (limit.day(userId) > 0)
    return offline(
      "The limit of 3,000 commands in 24 hours is reached. Try again later. Nothing ran.",
    );

  const callJson = JSON.stringify(call);
  const budget =
    call.tool === "shell"
      ? (call.input.timeoutMs ?? SHELL_RUN_MS)
      : FILE_RUN_MS;
  const now = deps.now();
  const queued = await withTx(deps.db, async (t) => {
    // Not `for update`: two computers that send to each other would each wait for the row the other's foreign key reads.
    const still = await t
      .selectFrom("app.computers")
      .select("id")
      .where("id", "=", target.id)
      .where("removed_at", "is", null)
      .where("disconnected_at", "is", null)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (still === undefined) return "away" as const;
    const { n } = await t
      .selectFrom("app.computer_commands")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .where("target_id", "=", target.id)
      .where("status", "=", "pending")
      .where("pickup_deadline", ">", new Date(now))
      .executeTakeFirstOrThrow();
    if (Number(n) >= PENDING_PER_TARGET) return "full" as const;
    const { id } = await t
      .insertInto("app.computer_commands")
      .values({
        user_id: userId,
        source_id: source.id,
        target_id: target.id,
        status: "pending",
        tool: call.tool,
        call_json: callJson,
        run_budget_ms: budget,
        created_at: new Date(now),
        pickup_deadline: new Date(now + PICKUP_MS),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const line = await appendAudit(t, {
      actorSub: userId,
      actorKind: "user",
      action: "computer_command.queued",
      targetType: "computer",
      targetId: target.id,
      after: {
        commandId: id,
        sourceComputerId: source.id,
        sourceRunnerRef: source.runnerRef,
        targetRunnerRef: target.runnerRef,
        callSha256: createHash("sha256").update(callJson).digest("hex"),
        callBytes: Buffer.byteLength(callJson),
      },
      result: "ok",
    });
    return { id, line };
  });
  if (queued === "away") return away();
  if (queued === "full")
    return offline(
      `${target.label} has ${PENDING_PER_TARGET} requests waiting. Try again in a moment. Nothing ran.`,
    );
  deps.log(queued.line);
  wake(`target:${target.id}`);
  return waitMs > 0
    ? follow(deps, caller, queued.id, waitMs)
    : { state: "running", id: queued.id, expiresAt: lastFinish(now, budget) };
}

/** It takes work now, as `targetLive` reads it. */
const polled = (deps: ServerDeps, { id }: ComputerRow) =>
  deps.db.kysely
    .updateTable("app.computers")
    .set({ last_poll_at: new Date(deps.now()) })
    .where("id", "=", id)
    .execute();

/** The commands that wait for the caller, held until there is one. */
export async function pendingFor(
  deps: ServerDeps,
  { computer }: ComputerCaller,
  waitMs: number,
): Promise<{ items: { id: string; expiresAt: string }[] }> {
  await endDropped(deps, computer.id);
  await polled(deps, computer);
  const rows = await hold(
    `target:${computer.id}`,
    Math.min(waitMs, POLL_MAX_MS),
    () =>
      deps.db.kysely
        .selectFrom("app.computer_commands")
        .select(["id", "pickup_deadline"])
        .where("target_id", "=", computer.id)
        .where("status", "=", "pending")
        .where("pickup_deadline", ">", new Date(deps.now()))
        .orderBy("created_at")
        .orderBy("id")
        .execute(),
    (found) => found.length > 0,
  );
  if (waitMs > 0) await polled(deps, computer);
  return {
    items: rows.map((r) => ({
      id: r.id,
      expiresAt: r.pickup_deadline.toISOString(),
    })),
  };
}

/** Hands the command to its target, once. What the target shares is read again: it may have changed since the enqueue. */
export async function claim(
  deps: ServerDeps,
  { userId, computer }: ComputerCaller,
  commandId: string,
): Promise<{ assignment: ComputerCommandAssignment }> {
  if (!isUuid(commandId)) throw notFound();
  const command = await deps.db.kysely
    .selectFrom("app.computer_commands")
    .select(["source_id", "run_budget_ms"])
    .where("id", "=", commandId)
    .where("target_id", "=", computer.id)
    .executeTakeFirst();
  if (command === undefined) throw notFound();
  const source = (await listComputers(deps, userId)).find(
    (r) => r.id === command.source_id,
  );
  const now = deps.now();
  const deadline = new Date(now + command.run_budget_ms + RUN_MARGIN_MS);
  const claimed = await withTx(deps.db, async (t) => {
    const row = await t
      .updateTable("app.computer_commands")
      .set({
        status: "claimed",
        claimed_at: new Date(now),
        run_deadline: deadline,
        call_json: null,
      })
      .where("id", "=", commandId)
      .where("status", "=", "pending")
      .where("pickup_deadline", ">", new Date(now))
      .returning([...FINISHED, sql<string>`old.call_json`.as("call")])
      .executeTakeFirst();
    if (row === undefined) throw gone();
    const { call, ...finished } = row;
    const grant = await usableGrant(t, computer, command.source_id);
    const secret = secretFolder(grant?.folders ?? []);
    if (source !== undefined && grant !== null && secret === null)
      return { source, grant, call: JSON.parse(call) as ComputerToolCall };
    const code: ComputerRefusalCode =
      secret === null ? "source_not_allowed" : "computer_not_allowed";
    const result: StoredRefusal = {
      status: "refused",
      code,
      ...(secret !== null && {
        message: secretMessage(computer.label, secret),
      }),
    };
    await t
      .updateTable("app.computer_commands")
      .set({
        status: "refused",
        completed_at: new Date(now),
        result_json: JSON.stringify(result),
      })
      .where("id", "=", commandId)
      .execute();
    return auditFinished(t, finished, "refused", { refusalCode: code });
  });
  if ("outcome" in claimed) {
    announce(deps, [claimed]);
    throw gone();
  }
  const { call, grant } = claimed;
  return {
    assignment: {
      id: commandId,
      source: asComputer(claimed.source, true),
      action: computerActionForToolCall(call),
      call,
      scope: { surface: "sandbox", ...grant },
      expiresAt: deadline.toISOString(),
    },
  };
}

type StoredRefusal = {
  status: "refused";
  code: ComputerRefusalCode;
  message?: string;
};

/** Stores what the target reports, once. Only the computer that claimed the command may, under whichever token it has now. */
export async function complete(
  deps: ServerDeps,
  { computer }: ComputerCaller,
  commandId: string,
  body: ComputerCommandCompleteRequest,
): Promise<{
  command: { id: string; status: ComputerCommandCompleteRequest["status"] };
}> {
  if (!isUuid(commandId)) throw notFound();
  // Its next poll is on its way, but the source may send again sooner. Before the transaction, which must not lock a computer after a command.
  await polled(deps, computer);
  const ended = await withTx(deps.db, async (t): Promise<Ended> => {
    const row = await t
      .updateTable("app.computer_commands")
      .set({
        status: body.status,
        completed_at: new Date(deps.now()),
        result_json: JSON.stringify(body),
      })
      .where("id", "=", commandId)
      .where("target_id", "=", computer.id)
      .where("status", "=", "claimed")
      .returning([...FINISHED])
      .executeTakeFirst();
    if (row === undefined) {
      const known = await t
        .selectFrom("app.computer_commands")
        .select("id")
        .where("id", "=", commandId)
        .where("target_id", "=", computer.id)
        .executeTakeFirst();
      throw known === undefined ? notFound() : gone();
    }
    switch (body.status) {
      case "done":
        return auditFinished(t, row, "done", {
          exitCode: body.exitCode,
          outputBytes: Buffer.byteLength(body.output),
        });
      case "failed":
        return auditFinished(t, row, "failed", { errorCode: body.error.code });
      case "refused":
        return auditFinished(t, row, "refused", { refusalCode: body.code });
    }
  });
  announce(deps, [ended]);
  return { command: { id: commandId, status: body.status } };
}

/** How the caller's command stands, held while it runs. Its output is handed over once, and then deleted. */
export function follow(
  deps: ServerDeps,
  { computer }: ComputerCaller,
  commandId: string,
  waitMs: number,
): Promise<ComputerExecution> {
  return hold(
    `command:${commandId}`,
    Math.min(waitMs, FOLLOW_MAX_MS),
    () => standing(deps, computer, commandId),
    (e) => e.state !== "running",
  );
}

async function standing(
  deps: ServerDeps,
  source: ComputerRow,
  id: string,
): Promise<ComputerExecution> {
  if (!isUuid(id)) throw notFound();
  const db = deps.db.kysely;
  const row = await db
    .selectFrom("app.computer_commands as c")
    // Also when it has been removed since.
    .innerJoin("app.computers as t", "t.id", "c.target_id")
    .innerJoin("app.computers as s", "s.id", "c.source_id")
    .select([
      "c.status",
      "c.created_at",
      "c.run_budget_ms",
      "c.claimed_at",
      "c.result_json",
      "t.label",
      "t.last_seen_at as lastSeenAt",
    ])
    .where("c.id", "=", id)
    .where("c.source_id", "=", source.id)
    // Its request may have been held since before it was cut off.
    .where("s.removed_at", "is", null)
    .where("s.disconnected_at", "is", null)
    .executeTakeFirst();
  if (row === undefined) throw notFound();
  switch (row.status) {
    case "pending":
    case "claimed":
      return {
        state: "running",
        id,
        expiresAt: lastFinish(row.created_at.getTime(), row.run_budget_ms),
      };
    case "expired":
      return row.claimed_at === null
        ? {
            state: "offline",
            message: notPickedUpMessage(row.label, seen(row), deps.now()),
            retryable: true,
            lastSeenAt: seen(row),
          }
        : {
            state: "unknown",
            id,
            message: `${row.label} did not report a result. The command may have run there.`,
          };
    case "done": {
      const read = await db
        .updateTable("app.computer_commands")
        .set({ result_json: null, result_read_at: new Date(deps.now()) })
        .where("id", "=", id)
        .where("result_read_at", "is", null)
        .returning(sql<string>`old.result_json`.as("result"))
        .executeTakeFirst();
      if (read === undefined)
        return {
          state: "unknown",
          id,
          message: "This result was already read.",
        };
      const { exitCode, output, truncated } = JSON.parse(
        read.result,
      ) as Extract<ComputerCommandCompleteRequest, { status: "done" }>;
      return { state: "done", id, exitCode, output, truncated };
    }
    case "failed": {
      const { error } = JSON.parse(row.result_json as string) as Extract<
        ComputerCommandCompleteRequest,
        { status: "failed" }
      >;
      return { state: "failed", id, error };
    }
    case "refused": {
      const { code, message } = JSON.parse(
        row.result_json as string,
      ) as StoredRefusal;
      return refused(code, row, message);
    }
  }
}
