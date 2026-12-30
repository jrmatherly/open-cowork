import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  RemoteSessionAnswerInput,
  RemoteSessionReadResult,
} from "@open-cowork/contract";
import {
  type AuditEvent,
  appendAudit,
  type Tx,
  withTx,
} from "@open-cowork/core";
import { auditedWrite } from "../admin/audit-write.js";
import type { ServerDeps } from "../deps.js";
import { runnerHub } from "../desktop-runners/hub.js";
import {
  listRunners,
  liveRunner,
  type RunnerRow,
} from "../desktop-runners/registry.js";
import type { RunnerCaller } from "../desktop-runners/tokens.js";
import type {
  CommandComplete,
  Inventory,
  Progress,
  RequestComplete,
} from "../desktop-runners/wire.js";
import { HttpError } from "../http/errors.js";
import { slidingWindow } from "../http/rate-limit.js";
import {
  listOfferedModels,
  OCW_DESKTOP_PROVIDER_ID,
} from "../models/offered.js";
import { withUserLock } from "../workspaces/lock.js";
import { newMessageId, newSessionId } from "./engine.js";
import {
  type ActionResult,
  atOpenMax,
  createLock,
  errorSet,
  OPEN,
  QUEUE_CLEARED,
  type Refusal,
  SESSION_LIMIT,
} from "./row.js";
import { clip, pendingFromDesktop, type RemoteSessionRow } from "./view.js";

/** Who asked: an agent's tool or the member's app, and the desktop session it runs in, if any. */
export type Caller = {
  source: "tool" | "app";
  desktopSessionId: string | null;
};
/** A caller that didn't say who it is can answer no permission. Name the real one where there is one: this one can't be told from the computer it runs on. */
export const UNNAMED: Caller = { source: "tool", desktopSessionId: null };

type RequestItem = { kind: "remote_session_request"; requestId: string };
export type WorkItem =
  | { kind: "remote_session_create"; commandId: string }
  | RequestItem;

/** Each follow-up's input as the computer reads it. */
type Inputs = {
  read: { from: "end"; cursor: null; limit: number };
  send: { prompt: string; messageId: string; model: null };
  stop: { messageId: string | null };
  answer: RemoteSessionAnswerInput;
};
type Results = {
  read: RemoteSessionReadResult;
  send: { messageId: string | null; alreadyPresent: boolean };
  stop: { stopped: boolean; reason: "different_turn" | null };
  answer: { requestId: string; alreadyAnswered: boolean };
};
type Action = keyof Inputs;
type Call = { [A in Action]: { action: A; input: Inputs[A] } }[Action];

const MIN = 60_000;
export const COMMAND_EXPIRY_MS = 10 * MIN;
const QUEUE_MAX = 5;
const CREATES_PER_MIN = 5;
const CREATES_PER_DAY = 100;
const WORK_MAX = 20;
const REQUEST_EXPIRY_MS = 30_000;
const REQUEST_WAIT_MS = REQUEST_EXPIRY_MS;
/** How long past its expiry a request the computer took still counts as under way. A later report is still taken. */
const REQUEST_GRACE_MS = MIN;
const REQUESTS_PER_MIN = 60;
/** The client's limit on one list of requests. */
const REQUEST_ITEMS_MAX = 5;
const DAY_MS = 24 * 60 * MIN;
/** An idle computer calls every minute, so one this quiet is asleep or closed. */
const CONNECTED_MS = 10 * MIN;

const UNKNOWN_COMPUTER: Refusal = {
  error: "unknown_computer",
  message: "No such computer. List your computers and pick one.",
};
const OWN_COMPUTER: Refusal = {
  error: "own_computer",
  message: "That is the computer you are using. Pick another one.",
};
const ACCESS_OFF: Refusal = {
  error: "desktop_access_off",
  message:
    "That computer doesn't allow tasks from your other devices. Open OpenWork there and allow it in Settings › Devices.",
};
const NOT_READY: Refusal = {
  error: "desktop_not_ready",
  message: "That computer hasn't finished connecting. Try again in a minute.",
};
const NO_WORKSPACE: Refusal = {
  error: "desktop_not_ready",
  message: "Open OpenWork on that computer and create a workspace first.",
};
const UNKNOWN_WORKSPACE: Refusal = {
  error: "unknown_workspace",
  message: "That computer has no such workspace.",
};
const NO_MODEL: Refusal = {
  error: "model_unavailable",
  message:
    "That computer has none of your organization's models yet. Open OpenWork there and try again.",
};
const MODELS_DOWN: Refusal = {
  error: "model_unavailable",
  message:
    "Your organization's models can't be reached right now. Try again in a moment.",
  retryable: true,
};
const RATE_LIMITED: Refusal = {
  error: "rate_limited",
  message:
    "Too many attempts to start tasks on your computers. Try again in a while.",
};
const BUSY: Refusal = {
  error: "desktop_busy",
  message: `That computer already has ${QUEUE_MAX} tasks waiting. Try again in a moment.`,
};
const DISCONNECTED: Refusal = {
  error: "unknown_session",
  message: "That computer was disconnected from your account.",
};
const TASKS_OWN_COMPUTER: Refusal = {
  error: "own_computer",
  message: "This task runs on the computer you are using. Work with it there.",
};
const NEEDS_PERSON: Refusal = {
  error: "permission_needs_person",
  message:
    "A permission on a computer can be answered only by a person, at that computer or in the OpenWork app.",
};
const NOT_YET: Refusal = {
  error: "session_starting",
  message: "That computer hasn't started the task yet. Try again in a moment.",
  retryable: true,
};
const TOO_MANY_REQUESTS: Refusal = {
  error: "rate_limited",
  message: "Too many requests to your computers. Try again in a minute.",
};
const UNCONFIRMED: Refusal = {
  error: "desktop_request_pending",
  message:
    "That computer hasn't confirmed yet. Check the task before sending it again.",
};
const UNREACHABLE = {
  error: "desktop_unreachable",
  message:
    "That computer didn't answer, so the task may still be running there. It no longer counts toward your limit.",
} satisfies Refusal;
/** The client's codes for a computer that takes nothing more for the task. */
const OUT_OF_REACH = new Set([
  "remote_access_off",
  "unknown_receipt",
  "command_session_retired",
]);
const NOT_CONTROLLED =
  "That computer no longer takes requests for this task, so it may still be running there. It no longer counts toward your limit.";
const STOPPED: Results["stop"] = { stopped: true, reason: null };

/** Codes that say our server ended the row. It acts on them, so a computer can't write one. */
const OUR_CODES = new Set([
  "revoked",
  "unknown_session",
  "interrupted",
  "desktop_timeout",
  "desktop_unreachable",
]);
/** The computer may still have started the task, and then the row must say so. */
const endedByUs = (r: RemoteSessionRow) => OUR_CODES.has(r.error_code ?? "");
const NOT_PICKED_UP =
  "That computer didn't pick up the task within 10 minutes. Check that OpenWork is open there.";
const NOT_STARTED =
  "That computer took the task but didn't start it. Try again.";

const isCallers = (by: Caller, runner: RunnerRow) =>
  by.desktopSessionId !== null && by.desktopSessionId === runner.session_id;

/** The workspace's default model when we offer it, else its first one we do. */
function pinnedModel(
  { defaultModel, models }: Inventory["workspaces"][number],
  offered: string[],
): string | undefined {
  const ours = models
    .filter(
      (m) =>
        m.providerId === OCW_DESKTOP_PROVIDER_ID && offered.includes(m.modelId),
    )
    .map((m) => m.modelId);
  return defaultModel?.providerId === OCW_DESKTOP_PROVIDER_ID &&
    ours.includes(defaultModel.modelId)
    ? defaultModel.modelId
    : ours[0];
}

/** Tasks on the member's own computers. The session row is also its create command, which the computer pulls. */
export class DesktopSessions {
  readonly #perMinute = slidingWindow(
    () => this.deps.now(),
    CREATES_PER_MIN,
    MIN,
  );
  readonly #perDay = slidingWindow(
    () => this.deps.now(),
    CREATES_PER_DAY,
    DAY_MS,
  );

  readonly #requests = slidingWindow(
    () => this.deps.now(),
    REQUESTS_PER_MIN,
    MIN,
  );
  /** Per task, so nothing else an agent does can keep a member from stopping it. */
  readonly #stops = slidingWindow(() => this.deps.now(), REQUESTS_PER_MIN, MIN);

  constructor(
    private readonly deps: Omit<ServerDeps, "workspaces">,
    private readonly requestWaitMs = REQUEST_WAIT_MS,
  ) {}

  /** The member's computers; `connected` says whether one was seen lately. One that has not described itself yet has no label and no workspaces. */
  async computers(userId: string, by: Caller) {
    if (!this.deps.config.desktopRunners) return [];
    const seenSince = this.deps.now() - CONNECTED_MS;
    return (await listRunners(this.deps, userId)).map((r) => {
      const inventory = r.inventory as Inventory | null;
      return {
        computerId: r.id,
        label: inventory?.computer.label ?? null,
        platform: r.platform,
        appVersion: r.app_version,
        connected: r.last_seen_at.getTime() >= seenSince,
        allowsTasks: r.access === "created",
        thisComputer: isCallers(by, r),
        workspaces: (inventory?.workspaces ?? []).map(
          ({ workspaceId, name, active }) => ({ workspaceId, name, active }),
        ),
      };
    });
  }

  async create(
    userId: string,
    input: {
      prompt: string;
      title: string;
      computerId: string;
      workspaceId?: string;
    },
    by: Caller,
  ): Promise<ActionResult<RemoteSessionRow>> {
    const runner = this.deps.config.desktopRunners
      ? await liveRunner(this.deps, userId, input.computerId)
      : null;
    if (runner === null) return UNKNOWN_COMPUTER;
    if (isCallers(by, runner)) return OWN_COMPUTER;
    if (runner.access !== "created") return ACCESS_OFF;
    const inventory = runner.inventory as Inventory | null;
    if (inventory === null) return NOT_READY;
    if (inventory.workspaces.length === 0) return NO_WORKSPACE;
    const workspace = inventory.workspaces.find((w) =>
      input.workspaceId === undefined
        ? w.active
        : w.workspaceId === input.workspaceId,
    );
    if (workspace === undefined) return UNKNOWN_WORKSPACE;
    const offered = await listOfferedModels(this.deps).catch((e) => {
      if (e instanceof HttpError) return null;
      throw e;
    });
    if (offered === null) return MODELS_DOWN;
    const model = pinnedModel(workspace, offered);
    if (model === undefined) return NO_MODEL;
    if (this.#perMinute(userId) > 0 || this.#perDay(userId) > 0)
      return RATE_LIMITED;
    const made = await withUserLock(createLock(userId), async () => {
      if (await atOpenMax(this.deps.db, userId)) return SESSION_LIMIT;
      if ((await this.#waiting(runner.id)) >= QUEUE_MAX) return BUSY;
      const id = newSessionId();
      const now = new Date(this.deps.now());
      return auditedWrite(
        this.deps,
        // Never the title: it defaults to the prompt's first line.
        auditOf("create", id, userId, runner.id, by, promptFacts(input.prompt)),
        async (trx) =>
          (await trx
            .insertInto("app.remote_sessions")
            .values({
              id,
              user_id: userId,
              title: input.title,
              state: "starting",
              target: "desktop",
              runner_id: runner.id,
              runner_label: inventory.computer.label,
              desktop_workspace_id: workspace.workspaceId,
              queued_text: input.prompt,
              queued_message_id: newMessageId(),
              queued_at: now,
              queued_model: model,
              created_at: now,
              updated_at: now,
            })
            .returningAll()
            .executeTakeFirstOrThrow()) as RemoteSessionRow,
      );
    });
    if (!("error" in made)) runnerHub.notify(runner.id);
    return made;
  }

  /** What the computer has not claimed yet: new tasks, then follow-ups, each oldest first. */
  async work(r: RunnerCaller): Promise<WorkItem[]> {
    const rows = await this.#unclaimed(r.runnerId)
      .where("queued_at", ">", this.#expired())
      .select("id")
      .orderBy("queued_at")
      .orderBy("id")
      .limit(WORK_MAX)
      .execute();
    return [
      ...rows.map(({ id }) => ({
        kind: "remote_session_create" as const,
        commandId: id,
      })),
      ...(await this.pendingRequests(r)),
    ];
  }

  /** Gives the command to the computer, once. */
  async claimCommand(r: RunnerCaller, commandId: string) {
    // The token lives only for the automation it is running (D91 as amended).
    if (r.heldOnly) throw new HttpError(409, "token_superseded");
    const row = await this.deps.db.kysely
      .updateTable("app.remote_sessions")
      .set({ claimed_at: new Date(this.deps.now()) })
      .where("id", "=", commandId)
      .where("runner_id", "=", r.runnerId)
      .where("state", "=", "starting")
      .where("claimed_at", "is", null)
      .where("queued_at", ">", this.#expired())
      .returning([
        "title",
        "queued_text",
        "queued_model",
        "queued_at",
        "desktop_workspace_id",
      ])
      .executeTakeFirst();
    if (row === undefined) {
      await this.#ofRunner(this.deps.db.kysely, r, commandId);
      throw new HttpError(409, "command_claimed");
    }
    return {
      commandId,
      kind: "remote_session_create" as const,
      // The database counts code points and the client UTF-16 units.
      title: clip(row.title, 120),
      prompt: row.queued_text,
      model: {
        providerId: OCW_DESKTOP_PROVIDER_ID,
        modelId: row.queued_model,
        variant: null,
      },
      expiresAt: (row.queued_at as Date).getTime() + COMMAND_EXPIRY_MS,
      workspaceId: row.desktop_workspace_id,
    };
  }

  /** The computer's outcome of a command it claimed; a repeat answers the stored one. */
  async completeCommand(
    r: RunnerCaller,
    commandId: string,
    body: CommandComplete,
  ) {
    const failed = {
      id: commandId,
      status: "failed" as const,
      sessionId: null,
      workspaceId: null,
    };
    let failedNow = false;
    const command = await withTx(this.deps.db, async (t) => {
      const row = await this.#ofRunner(t, r, commandId);
      const delivered = (sessionId: string) => ({
        id: commandId,
        status: "delivered" as const,
        sessionId,
        workspaceId: row.desktop_workspace_id,
      });
      if (row.desktop_session_id !== null)
        return delivered(row.desktop_session_id);
      if (row.error_code === "revoked")
        throw new HttpError(409, "command_session_retired");
      if (row.claimed_at === null)
        throw new HttpError(409, "command_not_claimed");
      if (row.state !== "starting" && !endedByUs(row)) return failed;
      const now = new Date(this.deps.now());
      if (body.status === "failed") {
        // It never started, so the member's stop stands.
        if (row.error_code === "interrupted") return failed;
        const { code, message } = computerError(body.error);
        await this.#set(t, commandId, errorSet(now, code, message));
        failedNow = true;
        return failed;
      }
      if (body.workspaceId !== row.desktop_workspace_id)
        throw new HttpError(400, "invalid_request");
      // The member stopped it while it was starting there, so it is stopped now that it can be.
      if (row.error_code === "interrupted")
        await this.#queue(t, commandId, {
          action: "stop",
          input: { messageId: null },
        });
      await this.#set(t, commandId, {
        ...QUEUE_CLEARED,
        state: "running",
        engine_created: true,
        desktop_session_id: body.sessionId,
        last_message_id: row.queued_message_id,
        delivered_at: now,
        error_code: null,
        error_message: null,
        updated_at: now,
      });
      return delivered(body.sessionId);
    });
    // Never its code, which the computer wrote.
    if (failedNow)
      this.deps.log(`remote-sessions: desktop create ${commandId} failed`);
    // It may have a stop waiting.
    runnerHub.notify(r.runnerId);
    return command;
  }

  /** The row follows what its computer says. The refusals are the codes the client reads. */
  async reportProgress(
    r: RunnerCaller,
    commandId: string,
    body: Progress,
  ): Promise<void> {
    const at = this.deps.now();
    // A computer whose clock runs ahead would otherwise make its next true report look stale.
    const observed = Math.min(body.observedAt, at);
    await withTx(this.deps.db, async (t) => {
      const row = await this.#ofRunner(t, r, commandId);
      if (row.error_code === "revoked")
        throw new HttpError(409, "command_session_retired");
      if (row.desktop_session_id === null)
        throw new HttpError(409, "command_session_conflict");
      const last = row.observed_at?.getTime() ?? 0;
      if (observed < last)
        throw new HttpError(409, "command_session_stale", undefined, {
          lastObservedAt: last,
        });
      const error =
        body.status !== "error"
          ? null
          : // A stopped turn reports itself as failed, but the member stopped it.
            row.error_code === "interrupted"
            ? { code: row.error_code, message: row.error_message }
            : computerError(body.error);
      const waiting = body.status === "waiting";
      const seen = {
        state: body.status,
        waiting_for: (waiting && body.waitingFor) || null,
        pending:
          waiting && body.pending ? [pendingFromDesktop(body.pending)] : null,
        message_count: body.messageCount ?? row.message_count,
        preview: body.finalText ? clip(body.finalText, 280) : row.preview,
        latest_step:
          body.latestStep === undefined
            ? row.latest_step
            : body.latestStep && clip(body.latestStep, 240),
        error_code: error?.code ?? null,
        error_message: error?.message ?? null,
      };
      const changed = (Object.keys(seen) as (keyof typeof seen)[]).some(
        (k) => !isDeepStrictEqual(seen[k], row[k]),
      );
      const now = new Date(at);
      await t
        .updateTable("app.remote_sessions")
        .set((eb) => ({
          observed_at: new Date(observed),
          ...(changed && {
            ...seen,
            pending: seen.pending && JSON.stringify(seen.pending),
            waiting_since: waiting ? (row.waiting_since ?? now) : null,
            version: eb("version", "+", 1),
            updated_at: now,
          }),
        }))
        .where("id", "=", commandId)
        .execute();
    });
  }

  /** A message the computer already has is not sent again. */
  async send(
    row: RemoteSessionRow,
    prompt: string,
    messageId: string,
    by: Caller,
  ): Promise<ActionResult<{ messageId: string; alreadyPresent: boolean }>> {
    const r = await this.request(
      row,
      { action: "send", input: { prompt, messageId, model: null } },
      by,
    );
    return "error" in r ? r : { ...r, messageId: r.messageId ?? messageId };
  }

  /** Asks the task's computer, and waits for its answer. Nothing it answers is stored but the task's state. */
  async request<C extends Call>(
    row: RemoteSessionRow,
    call: C,
    by: Caller,
  ): Promise<ActionResult<Results[C["action"]]>> {
    return (await this.#request(row, call, by)) as ActionResult<
      Results[C["action"]]
    >;
  }

  async #request(
    row: RemoteSessionRow,
    call: Call,
    by: Caller,
  ): Promise<ActionResult<Results[Action]>> {
    const runner = this.deps.config.desktopRunners
      ? await liveRunner(this.deps, row.user_id, row.runner_id ?? "")
      : null;
    if (runner === null) {
      await this.#end(row.id, "revoked", DISCONNECTED.message as string);
      return DISCONNECTED;
    }
    if (call.action !== "stop" && isCallers(by, runner))
      return TASKS_OWN_COMPUTER;
    let cur = await this.#fresh(row.id);
    if (
      call.action === "answer" &&
      (by.source !== "app" || by.desktopSessionId === null) &&
      answersPermission(cur ?? row, call.input)
    )
      return NEEDS_PERSON;
    if (cur?.desktop_session_id === null) {
      if (call.action !== "stop")
        return cur.state === "starting" ? NOT_YET : endOf(cur);
      if (await this.#stopStarting(cur, runner.id, by)) return STOPPED;
      cur = await this.#fresh(row.id);
    }
    // A revoked task stays so though its computer is back: none of its requests reach it.
    if (cur === null || cur.error_code === "revoked") return DISCONNECTED;
    if (call.action === "stop" && !isOpen(cur) && !(await this.#mayRun(cur)))
      return STOPPED;
    if (call.action === "send" && call.input.messageId === cur.last_message_id)
      return { messageId: cur.last_message_id, alreadyPresent: true };
    const stopping = call.action === "stop";
    if ((stopping ? this.#stops(row.id) : this.#requests(row.user_id)) > 0)
      return TOO_MANY_REQUESTS;

    const id = newRequestId();
    const answer = await withUserLock(createLock(row.user_id), async () => {
      if (!stopping && (await this.#waiting(runner.id)) >= QUEUE_MAX)
        return BUSY;
      // Before the request can be seen, so no answer finds nobody waiting.
      const answered = runnerHub.waitFor(runner.id, id, this.requestWaitMs);
      const queue = (t: Tx) => this.#queue(t, row.id, call, id);
      try {
        // A read is not audited (DR22).
        await (call.action === "read"
          ? withTx(this.deps.db, queue)
          : auditedWrite(
              this.deps,
              auditOf(
                call.action,
                row.id,
                row.user_id,
                runner.id,
                by,
                factsOf(call),
              ),
              queue,
            ));
      } catch (e) {
        runnerHub.settle(id, "closed");
        throw e;
      }
      // A revocation since the check above closed only the calls that waited by then.
      if ((await liveRunner(this.deps, row.user_id, runner.id)) === null)
        runnerHub.settle(id, "closed");
      // Boxed, so the lock is not held while the computer works.
      return { answered };
    });
    if ("error" in answer) return answer;
    runnerHub.notify(runner.id);
    const outcome = await answer.answered;
    // The member only sees a refusal, and an operator would see nothing of a cut event stream.
    const missed =
      outcome === "timeout" ||
      (typeof outcome === "object" && outcome.status === "failed");
    if (missed)
      this.deps.log(
        `remote-sessions: desktop ${call.action} ${row.id} ${outcome === "timeout" ? "timeout" : "failed"}`,
      );
    if (outcome === "closed") return DISCONNECTED;
    // Its request stays queued, and the computer may still take it.
    if (outcome === "stopping") return UNCONFIRMED;
    if (outcome === "timeout") {
      if (call.action !== "stop") return UNCONFIRMED;
      if (await this.#end(row.id, UNREACHABLE.error, UNREACHABLE.message))
        return UNREACHABLE;
      // Its own report may have ended the task meanwhile.
      const now = await this.#fresh(row.id);
      return now !== null && (await this.#mayRun(now)) ? UNREACHABLE : STOPPED;
    }
    if (outcome.status === "failed") {
      const { code, message } = clippedError(outcome.error);
      // No report will come either, so nothing else would ever free its place.
      if (call.action === "stop" && OUT_OF_REACH.has(code))
        await this.#end(row.id, UNREACHABLE.error, NOT_CONTROLLED);
      return { error: code, message };
    }
    const { action, result } = outcome.outcome;
    if (action === "stop" && hasStopped(result)) return STOPPED;
    return result as Results[Action];
  }

  /** The follow-ups this runner has not claimed, oldest first. */
  async pendingRequests(r: RunnerCaller): Promise<RequestItem[]> {
    const rows = await this.#openRequests(r.runnerId)
      .select("q.id")
      .orderBy("q.created_at")
      .orderBy("q.id")
      .limit(REQUEST_ITEMS_MAX)
      .execute();
    return rows.map(({ id }) => ({
      kind: "remote_session_request",
      requestId: id,
    }));
  }

  /** Gives the request to the computer, once. The session it names is always the one its own row holds. */
  async claimRequest(r: RunnerCaller, requestId: string) {
    const now = new Date(this.deps.now());
    const q = await this.deps.db.kysely
      .updateTable("app.remote_session_requests as q")
      .from("app.remote_sessions as s")
      .set({ status: "claimed", claimed_at: now })
      .whereRef("s.id", "=", "q.session_id")
      .where("q.id", "=", requestId)
      .where("s.runner_id", "=", r.runnerId)
      .where("s.error_code", "is distinct from", "revoked")
      .where("q.status", "=", "queued")
      .where("q.expires_at", ">", now)
      .returning([
        "q.session_id",
        "q.action",
        "q.input",
        "q.expires_at",
        "s.desktop_session_id",
        "s.desktop_workspace_id",
      ])
      .executeTakeFirst();
    if (q === undefined) {
      await withTx(this.deps.db, (t) => this.#requestOf(t, r, requestId));
      throw new HttpError(409, "request_claimed");
    }
    return {
      requestId,
      kind: "remote_session_request" as const,
      commandId: q.session_id,
      sessionId: q.desktop_session_id,
      workspaceId: q.desktop_workspace_id,
      engine: null,
      expiresAt: q.expires_at.getTime(),
      action: q.action,
      input: q.input,
    };
  }

  /** The computer's answer to a request it claimed: moves the row and wakes the caller. A repeat changes nothing. */
  async completeRequest(
    r: RunnerCaller,
    requestId: string,
    body: RequestComplete,
  ) {
    const { status, fresh } = await withTx(this.deps.db, async (t) => {
      const q = await this.#requestOf(t, r, requestId);
      if (q.status === "done" || q.status === "failed")
        return { status: q.status, fresh: false };
      if (q.claimed_at === null)
        throw new HttpError(409, "request_not_claimed");
      if (body.status === "done" && body.outcome.action !== q.action)
        throw new HttpError(400, "invalid_request");
      const now = new Date(this.deps.now());
      await t
        .updateTable("app.remote_session_requests")
        .set({ status: body.status, input: null, completed_at: now })
        .where("id", "=", requestId)
        .execute();
      if (body.status === "done") {
        const row = await this.#ofRunner(t, r, q.session_id);
        const set = effectOf(row, body.outcome, q.input, now);
        if (set !== null && row.error_code !== "revoked")
          // Dated, so a report from before it can't undo it.
          await this.#set(t, row.id, { ...set, observed_at: now });
      }
      return { status: body.status, fresh: true };
    });
    if (fresh) runnerHub.settle(requestId, body);
    return { id: requestId, status };
  }

  /** Ends the tasks of disconnected computers, which is all of them with the switch off, and those not started in time, and says how many. Clears requests nobody waits for. */
  async pass(): Promise<number> {
    const now = new Date(this.deps.now());
    await this.#clearRequests();
    const revoked = await this.deps.db.kysely
      .updateTable("app.remote_sessions")
      .set((eb) => ({
        ...errorSet(now, "revoked", DISCONNECTED.message as string),
        version: eb("version", "+", 1),
      }))
      .where("target", "=", "desktop")
      .where("state", "in", OPEN)
      // With the switch off no report comes either, so they would hold the member's places for good.
      .$if(this.deps.config.desktopRunners, (q) =>
        q.where("runner_id", "in", (eb) =>
          eb
            .selectFrom("app.desktop_runners")
            .select("id")
            .where("revoked_at", "is not", null),
        ),
      )
      .executeTakeFirst();
    const { numUpdatedRows } = await this.deps.db.kysely
      .updateTable("app.remote_sessions")
      .set((eb) => ({
        ...errorSet(now, "desktop_timeout", NOT_PICKED_UP),
        error_message: eb
          .case()
          .when("claimed_at", "is", null)
          .then(NOT_PICKED_UP)
          .else(NOT_STARTED)
          .end(),
        version: eb("version", "+", 1),
      }))
      .where("target", "=", "desktop")
      .where("state", "=", "starting")
      .where("queued_at", "<=", this.#expired())
      .executeTakeFirst();
    if (numUpdatedRows > 0n)
      this.deps.log(
        `remote-sessions: desktop not started in time ${numUpdatedRows}`,
      );
    return Number(revoked.numUpdatedRows + numUpdatedRows);
  }

  /** Commands queued at or before this are too old to start. */
  #expired(): Date {
    return new Date(this.deps.now() - COMMAND_EXPIRY_MS);
  }

  #unclaimed(runnerId: string) {
    return (
      this.deps.db.kysely
        .selectFrom("app.remote_sessions")
        .where("runner_id", "=", runnerId)
        // Implied by the runner, but PostgreSQL uses the queue's index only when told.
        .where("target", "=", "desktop")
        .where("state", "=", "starting")
        .where("claimed_at", "is", null)
    );
  }

  #openRequests(runnerId: string) {
    return this.deps.db.kysely
      .selectFrom("app.remote_session_requests as q")
      .innerJoin("app.remote_sessions as s", "s.id", "q.session_id")
      .where("s.runner_id", "=", runnerId)
      .where("s.error_code", "is distinct from", "revoked")
      .where("q.status", "=", "queued")
      .where("q.expires_at", ">", new Date(this.deps.now()));
  }

  async #clearRequests(): Promise<void> {
    const at = this.deps.now();
    await this.deps.db.kysely
      .updateTable("app.remote_session_requests")
      .set({ status: "expired", input: null })
      .where((eb) =>
        eb.or([
          eb("status", "=", "queued").and("expires_at", "<=", new Date(at)),
          eb("status", "=", "claimed").and(
            "expires_at",
            "<=",
            new Date(at - REQUEST_GRACE_MS),
          ),
        ]),
      )
      .execute();
    await this.deps.db.kysely
      .deleteFrom("app.remote_session_requests")
      .where("created_at", "<=", new Date(at - DAY_MS))
      .execute();
  }

  async #queue(
    t: Tx,
    sessionId: string,
    { action, input }: Call,
    id = newRequestId(),
  ): Promise<void> {
    const at = this.deps.now();
    await t
      .insertInto("app.remote_session_requests")
      .values({
        id,
        session_id: sessionId,
        action,
        input: JSON.stringify(input),
        status: "queued",
        created_at: new Date(at),
        expires_at: new Date(at + REQUEST_EXPIRY_MS),
      })
      .execute();
  }

  /** Ends the row if it is still open; says whether it was. */
  async #end(id: string, code: string, message: string): Promise<boolean> {
    const { numUpdatedRows } = await this.deps.db.kysely
      .updateTable("app.remote_sessions")
      .set((eb) => ({
        ...errorSet(new Date(this.deps.now()), code, message),
        version: eb("version", "+", 1),
      }))
      .where("id", "=", id)
      .where("state", "in", OPEN)
      .executeTakeFirst();
    return numUpdatedRows > 0n;
  }

  /** Whether a row that is not open may still have work on its computer. */
  async #mayRun(row: RemoteSessionRow): Promise<boolean> {
    if (row.error_code === UNREACHABLE.error) return true;
    const send = await this.deps.db.kysely
      .selectFrom("app.remote_session_requests")
      .select("id")
      .where("session_id", "=", row.id)
      .where("action", "=", "send")
      .where((eb) =>
        eb.or([
          eb("status", "=", "claimed"),
          eb("status", "=", "queued").and(
            "expires_at",
            ">",
            new Date(this.deps.now()),
          ),
        ]),
      )
      .limit(1)
      .executeTakeFirst();
    return send !== undefined;
  }

  /** Stops a task its computer has not started, or took and may yet start; false when it has, or it ended. */
  async #stopStarting(
    row: RemoteSessionRow,
    runnerId: string,
    by: Caller,
  ): Promise<boolean> {
    const line = await withTx(this.deps.db, async (t) => {
      const { numUpdatedRows } = await t
        .updateTable("app.remote_sessions")
        .set((eb) => ({
          ...errorSet(new Date(this.deps.now()), "interrupted", STOPPED_TEXT),
          version: eb("version", "+", 1),
        }))
        .where("id", "=", row.id)
        .where("desktop_session_id", "is", null)
        .where((eb) =>
          eb.or([
            eb("state", "=", "starting"),
            eb("error_code", "=", "desktop_timeout").and(
              "claimed_at",
              "is not",
              null,
            ),
          ]),
        )
        .executeTakeFirst();
      if (numUpdatedRows === 0n) return null;
      return appendAudit(t, {
        ...auditOf("stop", row.id, row.user_id, runnerId, by),
        result: "ok",
      });
    });
    if (line !== null) this.deps.log(line);
    return line !== null;
  }

  async #fresh(id: string): Promise<RemoteSessionRow | null> {
    const row = await this.deps.db.kysely
      .selectFrom("app.remote_sessions")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    return (row as RemoteSessionRow | undefined) ?? null;
  }

  /** The request, locked; another runner's reads as no such request. */
  async #requestOf(t: Tx, r: RunnerCaller, requestId: string) {
    const q = await t
      .selectFrom("app.remote_session_requests as q")
      .innerJoin("app.remote_sessions as s", "s.id", "q.session_id")
      .select([
        "q.session_id",
        "q.action",
        "q.input",
        "q.status",
        "q.claimed_at",
      ])
      .where("q.id", "=", requestId)
      .where("s.runner_id", "=", r.runnerId)
      .forUpdate("q")
      .executeTakeFirst();
    if (q === undefined) throw new HttpError(404, "request_not_found");
    return q;
  }

  /** Commands and follow-ups the runner has not taken yet. */
  async #waiting(runnerId: string): Promise<number> {
    const [commands, requests] = await Promise.all([
      this.#unclaimed(runnerId)
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .executeTakeFirstOrThrow(),
      this.#openRequests(runnerId)
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .executeTakeFirstOrThrow(),
    ]);
    return Number(commands.n) + Number(requests.n);
  }

  /** The command's row, locked in a transaction; another runner's reads as no such command. */
  async #ofRunner(
    t: Tx | ServerDeps["db"]["kysely"],
    r: RunnerCaller,
    commandId: string,
  ): Promise<RemoteSessionRow> {
    const row = await t
      .selectFrom("app.remote_sessions")
      .selectAll()
      .where("id", "=", commandId)
      .where("runner_id", "=", r.runnerId)
      .forUpdate()
      .executeTakeFirst();
    if (row === undefined) throw new HttpError(404, "command_not_found");
    return row as RemoteSessionRow;
  }

  async #set(
    t: Tx,
    id: string,
    values: Partial<
      Omit<RemoteSessionRow, "pending" | "version" | "created_at">
    > & { pending?: string | null },
  ): Promise<void> {
    await t
      .updateTable("app.remote_sessions")
      .set((eb) => ({ ...values, version: eb("version", "+", 1) }))
      .where("id", "=", id)
      .execute();
  }
}

const STOPPED_TEXT = "Stopped.";
const newRequestId = () => `req_${randomBytes(16).toString("hex")}`;
const isOpen = (r: RemoteSessionRow) =>
  (OPEN as readonly string[]).includes(r.state);

/** How a task that never started on its computer ended. */
const endOf = (r: RemoteSessionRow): Refusal => ({
  error: r.error_code ?? "desktop_error",
  message: r.error_message ?? undefined,
});

/** By the answer's kind, or by the request it names: a dismissal must not decide a permission either. */
const answersPermission = (r: RemoteSessionRow, a: RemoteSessionAnswerInput) =>
  a.kind === "permission" ||
  (r.pending ?? []).some(
    (p) => p.kind === "permission" && p.id === a.requestId,
  );

const promptFacts = (prompt: string) => ({
  promptSha256: createHash("sha256").update(prompt).digest("hex"),
  promptBytes: Buffer.byteLength(prompt),
});

const factsOf = (call: Call): object =>
  call.action === "send"
    ? promptFacts(call.input.prompt)
    : call.action === "answer"
      ? { kind: call.input.kind, requestId: call.input.requestId }
      : {};

/** DR22: never the prompt, the title, an answer's text or anything the computer said. */
const auditOf = (
  action: "create" | "send" | "stop" | "answer",
  id: string,
  userId: string,
  runnerId: string,
  by: Caller,
  facts: object = {},
): Omit<AuditEvent, "result"> => ({
  actorSub: userId,
  actorKind: "user",
  action: `remote_session.${action}`,
  targetType: "remote_session",
  targetId: id,
  after: {
    target: "desktop",
    runnerId,
    source: by.source,
    callerSession: by.desktopSessionId,
    ...facts,
  },
});

/** Without a reason, a computer that stopped nothing had nothing running (measured). It reports a task stopped before its first reply as running. */
const hasStopped = (r: Results["stop"]) => r.stopped || r.reason === null;

/** What a follow-up the computer carried out changes in the row; null when nothing. */
function effectOf(
  row: RemoteSessionRow,
  { action, result }: Extract<RequestComplete, { status: "done" }>["outcome"],
  input: unknown,
  now: Date,
) {
  if (action === "send" && !result.alreadyPresent)
    return {
      state: "running" as const,
      last_message_id:
        result.messageId ?? (input as Inputs["send"] | null)?.messageId,
      error_code: null,
      error_message: null,
      waiting_for: null,
      pending: null,
      waiting_since: null,
      updated_at: now,
    };
  // A finished task stays finished; one the computer already reported as failed was the member's stop.
  if (action === "stop" && hasStopped(result) && row.state !== "idle")
    return errorSet(now, "interrupted", STOPPED_TEXT);
  if (action === "answer") {
    const left = row.pending?.filter((p) => p.id !== result.requestId) ?? [];
    // A report may have moved the row on already.
    if (left.length === (row.pending?.length ?? 0)) return null;
    return {
      state: left.length === 0 ? ("running" as const) : row.state,
      waiting_for: left[0]?.kind ?? null,
      pending: left.length === 0 ? null : JSON.stringify(left),
      waiting_since: left.length === 0 ? null : row.waiting_since,
      updated_at: now,
    };
  }
  return null;
}

/** The computer's own words, clipped and storable. The client refuses a blank one. */
function clippedError(e: Progress["error"]) {
  return {
    code: clip(e?.code, 60).trim() || "desktop_error",
    message:
      clip(e?.message, 2_000).trim() || "The task failed on that computer.",
  };
}

/** The same for the row, whose own codes a computer can't write. */
function computerError(e: Progress["error"]) {
  const { code, message } = clippedError(e);
  return { code: OUR_CODES.has(code) ? "desktop_error" : code, message };
}
