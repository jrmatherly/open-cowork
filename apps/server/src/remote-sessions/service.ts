import { isDeepStrictEqual } from "node:util";
import type {
  CloudChatLiveReply,
  RemoteSessionReadResult as ReadResult,
  RemoteSessionAnswerInput as RemoteSessionAnswer,
} from "@open-cowork/contract";
import { appendAudit, OCW_TOOLS_MCP_ID, sql, withTx } from "@open-cowork/core";
import { auditedWrite } from "../admin/audit-write.js";
import { orgDefaultModel } from "../automations/default-model.js";
import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { slidingWindow } from "../http/rate-limit.js";
import { listOfferedModels, OCW_PROVIDER_ID } from "../models/offered.js";
import { startPassLoop } from "../pass-loop.js";
import { tryWithUserLock, withUserLock } from "../workspaces/lock.js";
import {
  type WorkspaceService,
  type WorkspaceState,
  workspaceRow,
} from "../workspaces/service.js";
import { type Caller, DesktopSessions, UNNAMED } from "./desktop.js";
import {
  type Engine,
  EngineError,
  type EngineFile,
  type EngineJob,
  type EngineMessage,
  engineFor,
  newMessageId,
  newRunId,
  newSessionId,
} from "./engine.js";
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
import {
  asleepPage,
  type EnginePending,
  endStatusOf,
  formAnswer,
  liveReply,
  pendingOf,
  type RemoteSessionRow,
  readResult,
  runsView,
  summaryOf,
} from "./view.js";

/** A cloud chat turn's agent, model (D61; the bare offered id) and files (D62). */
export type CloudTurn = {
  agent?: "build" | "plan";
  model?: string;
  files?: EngineFile[];
};

/** F3: one send or delivery over 8 MiB, or one download, at a time; `RemoteSessions` holds the process's only gate. */
export class FileGate {
  #held = false;

  /** The release, or null while another transfer holds the gate. */
  tryTake(): (() => void) | null {
    if (this.#held) return null;
    this.#held = true;
    return () => {
      this.#held = false;
    };
  }
}

export type RemoteSessionDeps = Omit<ServerDeps, "workspaces"> & {
  workspaces: Pick<WorkspaceService, "ensure" | "status">;
};

const PENDING_MAX = 5;

const SESSION_STARTING: Refusal = {
  error: "session_starting",
  message: "Your cloud computer is still starting. Try again in a moment.",
  retryable: true,
};
const REQUEST_FAILED: Refusal = {
  error: "request_failed",
  message:
    "Your cloud computer couldn't take the message. Try again in a moment.",
  retryable: true,
};
export const FILES_UNSUPPORTED: Refusal = {
  error: "files_unsupported",
  message: "This task can't take attachments. Remove them and send again.",
};
const MODEL_GONE: Refusal = {
  error: "model_unavailable",
  message: "That model isn't available any more. Reload and try again.",
};
const UNKNOWN: Refusal = {
  error: "unknown_session",
  message: "No such task.",
};
const MEMBER_ONLY: Refusal = {
  error: "member_only",
  message:
    "Only you can approve this. Open the cloud task in OpenWork and answer it there.",
};
const STALE: Refusal = {
  error: "stale_request",
  message: "That request is no longer waiting for an answer.",
};
const ASLEEP: Refusal = {
  error: "workspace_asleep",
  message: "Your cloud computer is asleep. Send a message to wake it.",
  retryable: false,
};
const STARTING: Refusal = {
  error: "workspace_starting",
  message: "Your cloud computer is starting. Try again in a moment.",
  retryable: true,
};
const ANSWER_REFUSED = {
  answer_unsupported: "This question can't be answered from here.",
  invalid_answer: "That answer doesn't match the question.",
};
const FULL_MESSAGE =
  "All cloud computers are busy right now. Try again in a few minutes.";
const REVOKED_MESSAGE = "Your access has ended.";
const TIMEOUT_MESSAGE = "Your cloud computer didn't start in time. Try again.";
const UNDELIVERED_MESSAGE =
  "Your message couldn't be delivered to your cloud computer. Send it again, with fewer or smaller files if it had any.";
const RESTARTED_MESSAGE = "Your cloud computer restarted, so the task stopped.";
const GONE_REQUEST_MESSAGE =
  "Your cloud computer restarted, so the request was dropped.";
const LOST_MESSAGE =
  "Your last message didn't reach your cloud computer. Send it again.";
const POD_MODEL_MESSAGE =
  "Your cloud computer doesn't have this model yet. It gets the org's current models the next time it starts. Try again later, or ask an admin to restart it.";
const EXPIRED_MESSAGE =
  "No one answered within 30 minutes, so the request was declined.";

const MIN = 60_000;
const CHAT_CREATES_PER_MIN = 20; // CC13
const QUEUE_DEADLINE = 5 * MIN; // S7
const REQUEST_DEADLINE = 30 * MIN; // S13
const LIVENESS = 2 * MIN; // S16
const SWEEP_WINDOW = MIN;
const CLOCK_SKEW = 5_000; // FR-I1: the pod's clock against ours
export const GATE_MIN = 8 * 1024 * 1024; // F3: smaller deliveries run as any 8 MiB body does
const FILE_RETRY_MS = 30_000; // F3: a refusing pod is not sent 28 MB every pass

/** One member's pod within a pass: one engine and one `active()`, resolved on first use. */
type PassCtx = {
  engine(): Promise<Engine>;
  active(): Promise<Set<string>>;
  /** F14: a call timed out or the pod was unreachable; skip the member's other rows. */
  down: boolean;
};

const errName = (e: unknown) => (e instanceof Error ? e.name : "unknown");
const rowLock = (id: string) => `remote-session:${id}`;
/** S9: the workspace was purged or recreated under the session. */
const isGone = (e: unknown) =>
  e instanceof EngineError &&
  e.status === 404 &&
  (e.code === "session_unavailable" || e.code === "session_not_found");
const isTerminal = (r: RemoteSessionRow) =>
  r.state === "error" &&
  (r.error_code === "unknown_session" || r.error_code === "revoked");
const cut = (s: string, n: number) => [...s].slice(0, n).join("");
const decodedBytes = (files: EngineFile[]) =>
  files.reduce((n, f) => n + Buffer.byteLength(f.data, "base64"), 0);

/** C3's actions on a member's remote sessions; the row is the only state (S10). */
export class RemoteSessions {
  /** F3: shared by sends, deliveries and downloads. */
  readonly fileGate = new FileGate();
  /** Sessions on the member's own computers, which no pod code may touch. */
  readonly desktop: DesktopSessions;
  readonly #ensuring = new Map<string, Promise<void>>();
  /** F3: when each row's last file delivery failed. */
  readonly #fileFailedAt = new Map<string, number>();
  readonly #chatCreates = slidingWindow(
    () => this.deps.now(),
    CHAT_CREATES_PER_MIN,
    MIN,
  );

  constructor(
    private readonly deps: RemoteSessionDeps,
    private readonly opts: { timeoutMs?: number; requestWaitMs?: number } = {},
  ) {
    this.desktop = new DesktopSessions(deps, opts.requestWaitMs);
  }

  /** In the member's workspace, or on their computer `computerId`. */
  async create(
    userId: string,
    input: {
      prompt: string;
      title?: string;
      computerId?: string;
      workspaceId?: string;
    },
    by: Caller = UNNAMED,
  ): Promise<ActionResult<RemoteSessionRow>> {
    const title = cut(
      input.title?.trim() || input.prompt.split("\n")[0]?.trim() || "Task",
      120,
    );
    const { computerId } = input;
    if (computerId !== undefined)
      return this.desktop.create(userId, { ...input, title, computerId }, by);
    const made = await withUserLock(createLock(userId), async () => {
      if (await atOpenMax(this.deps.db, userId)) return SESSION_LIMIT;
      const id = newSessionId();
      const now = this.#now();
      return auditedWrite(
        this.deps,
        {
          actorSub: userId,
          actorKind: "user",
          action: "remote_session.create",
          targetType: "remote_session",
          targetId: id,
          after: { title },
        },
        async (trx) =>
          (await trx
            .insertInto("app.remote_sessions")
            .values({
              id,
              user_id: userId,
              title,
              state: "starting",
              queued_text: input.prompt,
              queued_message_id: newMessageId(),
              queued_at: now,
              created_at: now,
              updated_at: now,
            })
            .returningAll()
            .executeTakeFirstOrThrow()) as RemoteSessionRow,
      );
    });
    if (!("error" in made)) this.#wake(userId);
    return made;
  }

  /** CC3: an idle cloud chat under the client's own id; never wakes the pod. */
  async createChat(
    userId: string,
    input: { sessionId: string; title: string },
  ): Promise<{ sessionId: string; title: string } | "exists" | "rate_limited"> {
    const { sessionId: id, title } = input;
    // The client retries create with the same id; a retry must not use up the limit.
    const prior = await this.owned(userId, id);
    if (prior?.cloud_chat) return { sessionId: id, title: prior.title };
    if (this.#chatCreates(userId) > 0) return "rate_limited";
    const now = this.#now();
    // Audited only when the insert made the row, so a retried create writes one audit row.
    const line = await withTx(this.deps.db, async (trx) => {
      const made = await trx
        .insertInto("app.remote_sessions")
        .values({
          id,
          user_id: userId,
          title,
          state: "idle",
          cloud_chat: true,
          created_at: now,
          updated_at: now,
        })
        .onConflict((oc) => oc.column("id").doNothing())
        .returning("id")
        .executeTakeFirst();
      if (made === undefined) return null;
      return appendAudit(trx, {
        actorSub: userId,
        actorKind: "user",
        action: "remote_session.create",
        targetType: "remote_session",
        targetId: id,
        after: { title, cloudChat: true },
        result: "ok",
      });
    });
    if (line !== null) {
      this.deps.log(line);
      return { sessionId: id, title };
    }
    const mine = await this.owned(userId, id);
    return mine?.cloud_chat ? { sessionId: id, title: mine.title } : "exists";
  }

  /** CC4: the member's cloud chats, newest first; the cursor is the last row's id. */
  async listChats(
    userId: string,
    cursor: string | undefined,
    limit: number,
  ): Promise<{
    chats: { sessionId: string; title: string }[];
    nextCursor: string | null;
  }> {
    let q = this.deps.db.kysely
      .selectFrom("app.remote_sessions")
      .select(["id", "title"])
      .where("user_id", "=", userId)
      .where("cloud_chat", "=", true);
    // A cursor that is not one of the member's chats compares with null, so the page is empty.
    if (cursor !== undefined)
      q = q.where(
        sql<boolean>`(created_at, id) < (
          select created_at, id from app.remote_sessions
          where id = ${cursor} and user_id = ${userId} and cloud_chat)`,
      );
    const rows = await q
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(limit + 1)
      .execute();
    const page = rows.slice(0, limit);
    return {
      chats: page.map((r) => ({ sessionId: r.id, title: r.title })),
      nextCursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
    };
  }

  /** The member's own computers, for `create` to name one. */
  computers(userId: string, by: Caller) {
    return this.desktop.computers(userId, by);
  }

  async owned(userId: string, id: string): Promise<RemoteSessionRow | null> {
    const r = await this.deps.db.kysely
      .selectFrom("app.remote_sessions")
      .selectAll()
      .where("id", "=", id)
      .where("user_id", "=", userId)
      .executeTakeFirst();
    return (r as RemoteSessionRow | undefined) ?? null;
  }

  /** The caller's rows among `ids`, in one query. */
  async rows(userId: string, ids: string[]): Promise<RemoteSessionRow[]> {
    if (ids.length === 0) return [];
    return (await this.deps.db.kysely
      .selectFrom("app.remote_sessions")
      .selectAll()
      .where("id", "in", ids)
      .where("user_id", "=", userId)
      .execute()) as RemoteSessionRow[];
  }

  async list(userId: string, limit: number): Promise<RemoteSessionRow[]> {
    return (await this.deps.db.kysely
      .selectFrom("app.remote_sessions")
      .selectAll()
      .where("user_id", "=", userId)
      .orderBy("created_at", "desc")
      .limit(limit)
      .execute()) as RemoteSessionRow[];
  }

  /** `gateHeld`: the caller already holds `fileGate` for this send's files. */
  async send(
    row: RemoteSessionRow,
    prompt: string,
    messageId: string,
    turn?: CloudTurn,
    opts: { gateHeld?: boolean } = {},
    by: Caller = UNNAMED,
  ): Promise<ActionResult<{ messageId: string; alreadyPresent: boolean }>> {
    if (row.target === "desktop")
      return this.desktop.send(row, prompt, messageId, by);
    const files = turn?.files ?? [];
    const early = sendRefusal(row, messageId);
    if (early !== undefined) return early;
    if (files.length > 0 && !row.cloud_chat) return FILES_UNSUPPORTED;
    if (
      turn?.model !== undefined &&
      !(await listOfferedModels(this.deps)).includes(turn.model)
    )
      return MODEL_GONE;
    // F7: a run records the org default when the send names no model; none when it is unset.
    const modelId = !row.cloud_chat
      ? null
      : (turn?.model ??
        (await orgDefaultModel(this.deps, () =>
          listOfferedModels(this.deps),
        ).catch((e) => {
          if (e instanceof HttpError) return null;
          throw e;
        })));
    return withUserLock(rowLock(row.id), async () => {
      const cur = await this.owned(row.user_id, row.id);
      if (cur === null) return UNKNOWN;
      const refused = sendRefusal(cur, messageId);
      if (refused !== undefined) return refused;
      const queue = async () => {
        const now = this.#now();
        const [queued, line] = await withTx(this.deps.db, async (trx) => {
          const q = (await trx
            .updateTable("app.remote_sessions")
            .set((eb) => ({
              state: "starting",
              queued_text: prompt,
              queued_message_id: messageId,
              queued_at: now,
              queued_agent: turn?.agent ?? null,
              queued_model: turn?.model ?? null,
              error_code: null,
              error_message: null,
              version: eb("version", "+", 1),
              updated_at: now,
            }))
            .where("id", "=", cur.id)
            .where("queued_text", "is", null)
            .returningAll()
            .executeTakeFirst()) as RemoteSessionRow | undefined;
          if (q === undefined || !cur.cloud_chat) return [q, null] as const;
          // F2: a requeue after an error replaces the message's files.
          await trx
            .deleteFrom("app.cloud_chat_files")
            .where("session_id", "=", cur.id)
            .where("message_id", "=", messageId)
            .execute();
          if (files.length > 0)
            await trx
              .insertInto("app.cloud_chat_files")
              .values(
                files.map((f, idx) => ({
                  session_id: cur.id,
                  message_id: messageId,
                  idx,
                  name: f.name,
                  mime: f.mime,
                  data: Buffer.from(f.data, "base64"),
                })),
              )
              .execute();
          // F7: the previous run's status as the row ends it; a steered turn's end is not known.
          await trx
            .updateTable("app.cloud_chat_runs")
            .set({
              status: isOpen(cur) ? "unknown" : endStatusOf(cur),
            })
            .where("session_id", "=", cur.id)
            .where("status", "is", null)
            .where("message_id", "!=", messageId)
            .execute();
          // A message sent again after a later one is the newest run again.
          await trx
            .deleteFrom("app.cloud_chat_runs")
            .where("session_id", "=", cur.id)
            .where("message_id", "=", messageId)
            .execute();
          await trx
            .insertInto("app.cloud_chat_runs")
            .values({
              id: newRunId(),
              session_id: cur.id,
              message_id: messageId,
              user_id: cur.user_id,
              model_id: modelId,
            })
            .execute();
          if (files.length === 0) return [q, null] as const;
          return [
            q,
            await appendAudit(trx, {
              actorSub: cur.user_id,
              actorKind: "user",
              action: "remote_session.send",
              targetType: "remote_session",
              targetId: cur.id,
              after: { files: files.length, bytes: decodedBytes(files) },
              result: "ok",
            }),
          ] as const;
        });
        if (line !== null) this.deps.log(line);
        // F3's backoff is for the failed delivery's retries, not the member's next send.
        if (queued !== undefined) this.#fileFailedAt.delete(cur.id);
        return queued;
      };
      // CC12: reopening a cloud chat counts against the cap; row lock, then member lock.
      // shortcut: process-local lock, one replica; move the count into the update's where clause before running two.
      const queued =
        cur.cloud_chat && !isOpen(cur)
          ? await withUserLock(createLock(cur.user_id), async () =>
              (await atOpenMax(this.deps.db, cur.user_id))
                ? SESSION_LIMIT
                : queue(),
            )
          : await queue();
      if (queued === undefined) return SESSION_STARTING;
      if ("error" in queued) return queued;
      if ((await this.deps.workspaces.status(cur.user_id)) !== "ready") {
        this.#wake(cur.user_id);
        return { messageId, alreadyPresent: false };
      }
      const failed = await this.#deliverLocked(queued, undefined, {
        files,
        gateHeld: opts.gateHeld,
      });
      // "later": the queue holds it and the pass delivers it.
      return typeof failed === "object"
        ? failed
        : { messageId, alreadyPresent: false };
    });
  }

  /** With `messageId`, stops only that turn (CC10). */
  async stop(
    row: RemoteSessionRow,
    messageId?: string,
    by: Caller = UNNAMED,
  ): Promise<
    ActionResult<{ stopped: boolean; reason: "different_turn" | null }>
  > {
    if (row.target === "desktop")
      return this.desktop.request(
        row,
        { action: "stop", input: { messageId: messageId ?? null } },
        by,
      );
    const done = { stopped: true, reason: null };
    return withUserLock(rowLock(row.id), async () => {
      const cur = await this.owned(row.user_id, row.id);
      if (cur === null) return UNKNOWN;
      // F13: an ended row stays as it is, so unknown_session and revoked stay terminal.
      if (!isOpen(cur)) return done;
      if (
        messageId !== undefined &&
        messageId !== (cur.queued_message_id ?? cur.last_message_id)
      )
        return { stopped: false, reason: "different_turn" };
      // A sleeping pod is not woken: its turn already ended with it.
      if (
        cur.engine_created &&
        (await this.deps.workspaces.status(cur.user_id)) === "ready"
      ) {
        const failed = await this.#engineCall(cur, (e) =>
          interruptTree(e, cur.id),
        );
        if (failed !== undefined) return failed;
      }
      await this.#toError(cur, "interrupted", "Stopped.", OPEN);
      return done;
    });
  }

  async answer(
    row: RemoteSessionRow,
    a: RemoteSessionAnswer,
    by?: Caller,
  ): Promise<ActionResult<{ requestId: string; alreadyAnswered: boolean }>> {
    if (row.target === "desktop")
      return this.desktop.request(
        row,
        { action: "answer", input: a },
        by ?? UNNAMED,
      );
    return withUserLock(rowLock(row.id), async () => {
      const cur = await this.owned(row.user_id, row.id);
      if (cur === null || isTerminal(cur)) return UNKNOWN;
      if (!cur.engine_created) return STALE;
      const ws = await this.deps.workspaces.status(cur.user_id);
      if (ws !== "ready") return ws === "starting" ? REQUEST_FAILED : STALE;
      let result: ActionResult<{
        requestId: string;
        alreadyAnswered: boolean;
      }> = STALE;
      const failed = await this.#engineCall(cur, async (e) => {
        const jobs = await jobsRead(e, cur.id);
        const p =
          cur.pending?.find((x) => x.id === a.requestId) ??
          (await podPending(e, cur.id, jobs, cur.pending)).find(
            (x) => x.id === a.requestId,
          );
        if (p === undefined) return;
        // An organization tool's prompt is there for the member; an agent may only turn it down.
        if (
          by?.source === "tool" &&
          p.kind === "permission" &&
          a.kind === "permission" &&
          a.decision !== "reject" &&
          (p.title === "" || p.title.startsWith(`${OCW_TOOLS_MCP_ID}_`))
        ) {
          result = MEMBER_ONLY;
          return;
        }
        const reply = await replyTo(e, p.sid ?? cur.id, p, a).catch(
          (err: unknown) => {
            // Only the root's session going away ends the row.
            if (p.sid !== undefined && isGone(err)) return true;
            throw err;
          },
        );
        if (typeof reply !== "boolean") {
          result = reply;
          return;
        }
        const pending = await podPending(
          e,
          cur.id,
          jobs,
          cur.pending?.filter((x) => x.id !== p.id) ?? null,
        );
        const now = this.#now();
        await this.deps.db.kysely
          .updateTable("app.remote_sessions")
          .set((eb) => ({
            // A queued prompt is still to be delivered.
            state: cur.queued_text === null ? "running" : "starting",
            error_code: null,
            error_message: null,
            waiting_for: null,
            pending: pending.length === 0 ? null : JSON.stringify(pending),
            // A request still pending starts its own 30-minute clock (S13).
            waiting_since: pending.length === 0 ? null : now,
            version: eb("version", "+", 1),
            updated_at: now,
          }))
          .where("id", "=", cur.id)
          .where("state", "=", cur.state)
          .execute();
        result = { requestId: a.requestId, alreadyAnswered: reply };
      });
      return failed ?? result;
    });
  }

  async read(
    row: RemoteSessionRow,
    limit: number,
    by: Caller = UNNAMED,
  ): Promise<ActionResult<ReadResult>> {
    const n = Math.min(limit, 100);
    if (row.target === "desktop")
      return this.desktop.request(
        row,
        { action: "read", input: { from: "end", cursor: null, limit: n } },
        by,
      );
    // Nothing to read until the first delivery creates the engine session.
    if (!row.engine_created) return readResult(row, [], n);
    const ws = await this.deps.workspaces.status(row.user_id);
    if (ws === "starting") return STARTING;
    // S5: a read never wakes. A cloud chat opens with a notice so the member can send, which wakes.
    if (row.cloud_chat && (ws === "suspended" || ws === "absent"))
      return asleepPage(row, n);
    if (ws !== "ready") return ASLEEP;
    let out: ReadResult | undefined;
    const failed = await this.#engineCall(row, async (e) => {
      // Room for the idle and other messages readResult leaves out; FR-I2 keeps the page small.
      const msgs = await e.messages(row.id, n + 20);
      out = readResult(row, msgs, n);
      const count = summaryOf(msgs).messageCount;
      if (count !== row.message_count)
        await this.deps.db.kysely
          .updateTable("app.remote_sessions")
          .set((eb) => ({
            // Not `updated_at`: on an ended row that is when it ended, which the sweep reads.
            message_count: count,
            version: eb("version", "+", 1),
          }))
          .where("id", "=", row.id)
          .execute();
    });
    return failed ?? (out as ReadResult);
  }

  /** F6: one attached file of a cloud chat's user message; never wakes the pod, and a pod 404 ends nothing. A large one holds the gate until `sent`. */
  async fileOf(
    row: RemoteSessionRow,
    messageId: string,
    index: number,
    sent: Promise<unknown>,
  ): Promise<Buffer | "asleep" | "busy" | null> {
    if (!row.cloud_chat || !row.engine_created) return null;
    if ((await this.deps.workspaces.status(row.user_id)) !== "ready")
      return "asleep";
    // F3: the pod's single-message read carries every file of the message, so every download takes the gate.
    const release = this.fileGate.tryTake();
    if (release === null) return "busy";
    let sending = false;
    try {
      const e = await this.#engine(row.user_id);
      const file = await e.messageFile(row.id, messageId, index);
      // A large file stays in memory until the member has read it.
      if (file !== null && file.length > GATE_MIN) {
        sending = true;
        void sent.then(release);
      }
      return file;
    } finally {
      if (!sending) release();
    }
  }

  /** F9: the reply being written, or null (404) for anything else; never wakes the pod or ends the row. */
  async liveOf(row: RemoteSessionRow): Promise<CloudChatLiveReply | null> {
    if (!row.cloud_chat || !row.engine_created) return null;
    if ((await this.deps.workspaces.status(row.user_id)) !== "ready")
      return null;
    try {
      const e = await this.#engine(row.user_id);
      return liveReply((await e.messages(row.id, 1, "assistant"))[0]);
    } catch (e) {
      // The client stops polling quietly on any error; a 200 refusal would fail its strict parse.
      if (e instanceof EngineError) return null;
      throw e;
    }
  }

  /** F7: the chat's run history from the database, newest first; never calls the pod. */
  async runsOf(row: RemoteSessionRow, orgId: string) {
    const runs = await this.deps.db.kysely
      .selectFrom("app.cloud_chat_runs")
      .select([
        "id",
        "message_id",
        "user_id",
        "model_id",
        "status",
        "created_at",
      ])
      .where("session_id", "=", row.id)
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(100)
      .execute();
    return runsView(row, orgId, runs);
  }

  /** S11: every open session ends `revoked`; no pod call (P7 removes the pod first). */
  async endOnAccessEnd(userId: string): Promise<void> {
    await this.deps.db.kysely
      .updateTable("app.remote_sessions")
      .set((eb) => ({
        ...errorSet(this.#now(), "revoked", REVOKED_MESSAGE),
        version: eb("version", "+", 1),
      }))
      .where("user_id", "=", userId)
      .where("state", "in", OPEN)
      .execute();
  }

  /** Copies each open session's pod state into its row; the number of rows the desktop sees change. */
  async pass(): Promise<number> {
    const rows = (await this.deps.db.kysely
      .selectFrom("app.remote_sessions")
      .selectAll()
      .where("target", "=", "cloud")
      .where("state", "in", OPEN)
      .orderBy("created_at")
      .execute()) as RemoteSessionRow[];
    const byUser = Map.groupBy(rows, (r) => r.user_id);
    const done = await Promise.allSettled(
      [...byUser].map(([userId, mine]) => this.#passUser(userId, mine)),
    );
    let changed = 0;
    for (const d of done)
      if (d.status === "fulfilled") changed += d.value;
      else this.deps.log(`remote-sessions: pass ${errName(d.reason)}`);
    await this.#sweep();
    changed += await this.desktop.pass();
    // F2: files whose message is no longer queued: delivered elsewhere, or the queue ended.
    await sql`delete from app.cloud_chat_files f using app.remote_sessions r
      where r.id = f.session_id
        and r.queued_message_id is distinct from f.message_id`.execute(
      this.deps.db.kysely,
    );
    for (const [id, at] of this.#fileFailedAt)
      if (this.deps.now() - at >= FILE_RETRY_MS) this.#fileFailedAt.delete(id);
    return changed;
  }

  /**
   * A helper's late result can wake a parent after Stop or expiry; such a parent is interrupted
   * again. Changes no row and never wakes a pod.
   */
  async #sweep(): Promise<void> {
    const rows = await this.deps.db.kysely
      .selectFrom("app.remote_sessions")
      .select(["id", "user_id"])
      .where("target", "=", "cloud")
      .where("state", "=", "error")
      .where("error_code", "in", ["interrupted", "request_expired"])
      .where("engine_created", "=", true)
      .where("updated_at", ">=", new Date(this.deps.now() - SWEEP_WINDOW))
      .execute();
    const byUser = Map.groupBy(rows, (r) => r.user_id);
    const done = await Promise.allSettled(
      [...byUser].map(([userId, mine]) => this.#sweepUser(userId, mine)),
    );
    // The engine already logged its own failures.
    for (const d of done)
      if (d.status === "rejected" && !(d.reason instanceof EngineError))
        this.deps.log(`remote-sessions: sweep ${errName(d.reason)}`);
  }

  async #sweepUser(userId: string, rows: { id: string }[]): Promise<void> {
    if ((await this.deps.workspaces.status(userId)) !== "ready") return;
    const e = await this.#engine(userId);
    for (const { id } of rows) {
      await tryWithUserLock(rowLock(id), async () => {
        // A send may have reopened the row since the query; its turn is not ours to stop.
        const row = await this.owned(userId, id);
        if (row?.state !== "error" || !(await e.active()).has(id)) return;
        // A user message from after the stop was sent in the browser workspace; a helper's result is not one.
        // When the messages can't be read, the member's stop wins.
        const newest = (await e.messages(id, 100).catch(() => [])).find(
          (m) => m?.type === "user",
        );
        const sent = newest?.time?.created;
        if (
          newest?.id !== row.last_message_id &&
          typeof sent === "number" &&
          sent > row.updated_at.getTime()
        )
          return;
        await interruptTree(e, id);
      });
    }
  }

  async #passUser(userId: string, rows: RemoteSessionRow[]): Promise<number> {
    const ws = await this.deps.workspaces.status(userId);
    let engine: Promise<Engine> | undefined;
    let active: Promise<Set<string>> | undefined;
    const ctx: PassCtx = {
      down: false,
      engine: () => {
        engine ??= this.#engine(userId);
        return engine;
      },
      active: () => {
        active ??= ctx.engine().then((e) => e.active());
        return active;
      },
    };
    let changed = 0;
    for (const row of rows) {
      if (ctx.down) break;
      const run = tryWithUserLock(rowLock(row.id), () =>
        this.#observe(row, ws, ctx),
      );
      if (run === null) continue;
      try {
        if (await run) changed++;
      } catch (e) {
        this.deps.log(`remote-sessions: pass ${row.id} ${errName(e)}`);
      }
    }
    return changed;
  }

  /** One row of the pass, under its lock; true when the desktop sees a change. */
  async #observe(
    row: RemoteSessionRow,
    ws: WorkspaceState,
    ctx: PassCtx,
  ): Promise<boolean> {
    const cur = await this.owned(row.user_id, row.id);
    if (cur === null || !(OPEN as readonly string[]).includes(cur.state))
      return false;
    const now = this.deps.now();
    if (ws === "revoked") {
      await this.#toError(cur, "revoked", REVOKED_MESSAGE, OPEN);
      return true;
    }
    if (cur.queued_text !== null) {
      // S7, whatever the workspace says, so an engine that keeps refusing frees its S4 slot.
      if (
        cur.queued_at !== null &&
        now - cur.queued_at.getTime() >= QUEUE_DEADLINE
      ) {
        this.deps.log(`remote-sessions: queue deadline ${cur.id} ${ws}`);
        await this.#toError(
          cur,
          "workspace_timeout",
          ws === "ready" ? UNDELIVERED_MESSAGE : TIMEOUT_MESSAGE,
          OPEN,
        );
        return true;
      }
      if (ws === "ready") {
        const failed = await this.#deliverLocked(cur, ctx);
        return failed === undefined || failed === UNKNOWN;
      }
      // S15; `full` comes from ensure's own result.
      if (ws === "suspended" || ws === "absent") this.#wake(cur.user_id);
      return false;
    }
    if (ws === "suspended" || ws === "absent") {
      if (cur.state === "waiting")
        await this.#toError(cur, "request_expired", GONE_REQUEST_MESSAGE, OPEN);
      else if (cur.state === "running")
        await this.#toError(cur, "interrupted", RESTARTED_MESSAGE, OPEN);
      else return false;
      return true;
    }
    if (ws !== "ready") return false;
    let changed = false;
    const failed = await this.#engineCall(
      cur,
      async (e) => {
        changed = await this.#observeReady(e, cur, ctx);
      },
      ctx,
    );
    return changed || failed === UNKNOWN;
  }

  async #observeReady(
    e: Engine,
    cur: RemoteSessionRow,
    ctx: PassCtx,
  ): Promise<boolean> {
    // Null when the read failed: the root's requests are still read, but the turn can't end.
    const jobs = await jobsRead(e, cur.id);
    const [pending, page] = await Promise.all([
      podPending(e, cur.id, jobs, cur.pending),
      e.messages(cur.id, 10),
    ]);
    const now = this.#now();
    // A partly answered list is not a new request: its clock keeps running.
    const waitingSince =
      pending.length === 0
        ? null
        : cur.waiting_since !== null &&
            cur.pending?.some((p) => p.id === pending[0]?.id)
          ? cur.waiting_since
          : now;
    if (
      waitingSince !== null &&
      now.getTime() - waitingSince.getTime() >= REQUEST_DEADLINE
    ) {
      await this.#expire(e, cur, pending, ctx);
      return true;
    }

    const summary = summaryOf(page);
    const running = {
      state: "running",
      waiting_for: null,
      pending: null,
      error_code: null,
      error_message: null,
    } as const;
    const stopped = (message: string) =>
      ({
        ...running,
        state: "error",
        error_code: "interrupted",
        error_message: message,
      }) as const;
    // FR-I5: a restart drops a waiting request; a running turn stops.
    const restarted =
      cur.state === "waiting"
        ? ({
            ...running,
            state: "error",
            error_code: "request_expired",
            error_message: GONE_REQUEST_MESSAGE,
          } as const)
        : stopped(RESTARTED_MESSAGE);
    let next: Pick<
      RemoteSessionRow,
      "state" | "waiting_for" | "pending" | "error_code" | "error_message"
    > = running;
    if (pending.length > 0)
      next = {
        ...running,
        state: "waiting",
        waiting_for: (pending[0] as EnginePending).kind,
        pending,
      };
    else if (!(await ctx.active()).has(cur.id)) {
      // D45: a helper's result can wake the root long after delivery; its grace starts then.
      // A waiting root is always in `active` (measured), so it keeps the grace from delivery.
      const newest =
        cur.state === "waiting" ? undefined : page[0]?.time?.created;
      const live =
        cur.delivered_at !== null &&
        now.getTime() -
          Math.max(
            cur.delivered_at.getTime(),
            typeof newest === "number" ? newest : 0,
          ) >=
          LIVENESS;
      // S16: idle only on an idle message newer than our prompt.
      let end: Awaited<ReturnType<typeof turnEnd>> | "restarted" =
        await turnEnd(e, cur, page);
      // FR-I5: a restart ends the turn with no idle and doesn't resume it. The page was read
      // before workDone's `active`, so a turn that ended in between is read again first.
      if (
        end === undefined &&
        live &&
        jobs !== null &&
        (await workDone(e, cur.id, jobs))
      )
        end =
          (await turnEnd(e, cur, await e.messages(cur.id, 10))) ?? "restarted";
      if (end === "lost") {
        if (live) next = stopped(LOST_MESSAGE);
      } else if (end === "restarted") {
        next = restarted;
      } else if (end?.outcome === "interrupted") {
        await interruptTree(e, cur.id);
        next = stopped("Stopped.");
      } else if (
        end?.outcome === "failed" &&
        end.error?.type === "provider.no-route"
      ) {
        // CC15: the pod lacks the model; it gets the org's list only when it next starts.
        await this.#toError(cur, "model_unavailable", POD_MODEL_MESSAGE, OPEN);
        return true;
      } else if (
        end !== undefined &&
        jobs !== null &&
        (await workDone(e, cur.id, jobs)) &&
        // Read again for the same reason: a helper's result may have woken the root.
        typeof (await turnEnd(e, cur, await e.messages(cur.id, 10))) ===
          "object"
      ) {
        // A job this turn started that is listed but not in `active` died in a restart, or just finished.
        const since = (cur.delivered_at?.getTime() ?? Infinity) - CLOCK_SKEW;
        const mine = jobs.filter(
          (j) => j.started !== undefined && j.started >= since,
        );
        if (mine.length === 0) next = { ...running, state: "idle" };
        else if (live) {
          // A finished helper leaves the list; a dead one stays listed `running`.
          const again = await jobsRead(e, cur.id);
          const listed = mine.filter((m) => again?.some((j) => j.id === m.id));
          // A fresh `active` read: a helper that moved between reads is not dead.
          if (listed.length > 0) {
            const act = await e.active();
            if (listed.some((m) => !act.has(m.childSessionID ?? "")))
              next = restarted;
          }
        }
      }
    }
    const preview = summary.preview ?? cur.preview;
    const latestStep = summary.latestStep ?? cur.latest_step;
    const visible =
      next.state !== cur.state ||
      next.waiting_for !== cur.waiting_for ||
      next.error_code !== cur.error_code ||
      next.error_message !== cur.error_message ||
      preview !== cur.preview ||
      latestStep !== cur.latest_step ||
      // Not by string: jsonb keeps its own key order.
      !isDeepStrictEqual(next.pending, cur.pending);
    const r = await this.deps.db.kysely
      .updateTable("app.remote_sessions")
      .set((eb) => ({
        observed_at: now,
        waiting_since: waitingSince,
        ...(visible && {
          ...next,
          pending: next.pending === null ? null : JSON.stringify(next.pending),
          preview,
          latest_step: latestStep,
          version: eb("version", "+", 1),
          updated_at: now,
        }),
      }))
      .where("id", "=", cur.id)
      .where("version", "=", cur.version)
      .executeTakeFirst();
    return visible && r.numUpdatedRows > 0n;
  }

  /**
   * S13: declines every pending request, stops the turn and ends the row `request_expired`.
   * The row ends even when a decline or the interrupt fails, so no request pins the pod.
   */
  async #expire(
    e: Engine,
    cur: RemoteSessionRow,
    pending: EnginePending[],
    ctx: PassCtx,
  ): Promise<void> {
    const declined = await Promise.allSettled(
      pending.map((p) =>
        replyTo(e, p.sid ?? cur.id, p, { kind: "dismiss", requestId: p.id }),
      ),
    );
    const [interrupted] = await Promise.allSettled([interruptTree(e, cur.id)]);
    for (const d of [...declined, interrupted])
      if (d?.status === "rejected") {
        const err: unknown = d.reason;
        // The engine already logged its own failures as `<op> <sid> <status|name|parse>`.
        if (!(err instanceof EngineError))
          this.deps.log(`remote-sessions: expire ${cur.id} ${errName(err)}`);
        else if (err.code === "timeout" || err.code === "pod_unreachable")
          ctx.down = true;
      }
    // Audited only when the row was still open: access may have ended it meanwhile.
    const line = await withTx(this.deps.db, async (trx) => {
      const r = await trx
        .updateTable("app.remote_sessions")
        .set((eb) => ({
          ...errorSet(this.#now(), "request_expired", EXPIRED_MESSAGE),
          observed_at: this.#now(),
          version: eb("version", "+", 1),
        }))
        .where("id", "=", cur.id)
        .where("state", "in", OPEN)
        .executeTakeFirst();
      if (r.numUpdatedRows === 0n) return null;
      return appendAudit(trx, {
        actorSub: null,
        actorKind: "system",
        action: "remote_session.request_expired",
        targetType: "remote_session",
        targetId: cur.id,
        after: { userId: cur.user_id, requests: pending.map((p) => p.id) },
        result: "ok",
      });
    });
    if (line !== null) this.deps.log(line);
  }

  /** F2: a queued message's files, as base64 from SQL: node-postgres hands bytea over as hex text, twice the size. */
  async #waitingFiles(sessionId: string, messageId: string) {
    return (await this.deps.db.kysely
      .selectFrom("app.cloud_chat_files")
      .select([
        "name",
        "mime",
        sql<string>`translate(encode(data, 'base64'), E'\\n', '')`.as("data"),
      ])
      .where("session_id", "=", sessionId)
      .where("message_id", "=", messageId)
      .orderBy("idx")
      .execute()) satisfies EngineFile[];
  }

  /**
   * S14: the only code that creates the engine session or sends a prompt; the caller holds
   * the row's lock and the row's queue is set. Undefined when delivered; "later" when its files
   * wait for the gate or for FILE_RETRY_MS (F3), with no pod call; otherwise the refusal.
   */
  async #deliverLocked(
    row: RemoteSessionRow,
    ctx?: PassCtx,
    given?: { files: EngineFile[]; gateHeld?: boolean },
  ): Promise<Refusal | "later" | undefined> {
    const { db } = this.deps;
    const mid = row.queued_message_id as string;
    // F2: a send has its files in hand; the pass sizes the waiting rows before reading any.
    let count = 0;
    let bytes = 0;
    if (given !== undefined) {
      count = given.files.length;
      bytes = decodedBytes(given.files);
    } else if (row.cloud_chat) {
      const size = await db.kysely
        .selectFrom("app.cloud_chat_files")
        .select((eb) => [
          eb.fn.countAll<number>().as("n"),
          sql<string>`coalesce(sum(octet_length(data)), 0)`.as("bytes"),
        ])
        .where("session_id", "=", row.id)
        .where("message_id", "=", mid)
        .executeTakeFirstOrThrow();
      count = Number(size.n);
      bytes = Number(size.bytes);
    }
    const failedAt = this.#fileFailedAt.get(row.id);
    if (
      count > 0 &&
      failedAt !== undefined &&
      this.deps.now() - failedAt < FILE_RETRY_MS
    )
      return "later";
    const release =
      bytes > GATE_MIN && !given?.gateHeld ? this.fileGate.tryTake() : () => {};
    if (release === null) return "later";
    let failed: Refusal | undefined;
    try {
      const files =
        count === 0
          ? undefined
          : (given?.files ?? (await this.#waitingFiles(row.id, mid)));
      failed = await this.#engineCall(
        row,
        async (e) => {
          const model =
            row.queued_model === null
              ? undefined
              : { id: row.queued_model, providerID: OCW_PROVIDER_ID };
          if (!row.engine_created) {
            await e.createSession(row.id, row.title, {
              ...(row.queued_agent !== null && { agent: row.queued_agent }),
              ...(model && { model }),
            });
            await db.kysely
              .updateTable("app.remote_sessions")
              .set({ engine_created: true })
              .where("id", "=", row.id)
              .where("engine_created", "=", false)
              .execute();
          } else {
            // D61: the v2 prompt takes neither, so a later turn switches first.
            if (row.queued_agent !== null)
              await e.switchAgent(row.id, row.queued_agent);
            if (model) await e.switchModel(row.id, model);
          }
          await e.prompt(row.id, row.queued_text as string, mid, files);
        },
        ctx,
      );
    } finally {
      release();
    }
    if (failed !== undefined) {
      if (count > 0) this.#fileFailedAt.set(row.id, this.deps.now());
      return failed;
    }
    this.#fileFailedAt.delete(row.id);
    const now = this.#now();
    await withTx(db, async (trx) => {
      await trx
        .updateTable("app.remote_sessions")
        .set((eb) => ({
          state: "running",
          last_message_id: row.queued_message_id,
          delivered_at: now,
          ...QUEUE_CLEARED,
          error_code: null,
          error_message: null,
          waiting_for: null,
          pending: null,
          waiting_since: null,
          version: eb("version", "+", 1),
          updated_at: now,
        }))
        .where("id", "=", row.id)
        .where("queued_message_id", "=", mid)
        .execute();
      if (count > 0)
        await trx
          .deleteFrom("app.cloud_chat_files")
          .where("session_id", "=", row.id)
          .where("message_id", "=", mid)
          .execute();
    });
    // S18: delivery is work, so neither the reaper nor an eviction takes the pod before the engine reports busy.
    await db.kysely
      .updateTable("app.workspaces")
      .set({ last_active_at: now })
      .where("user_id", "=", row.user_id)
      .execute();
    return undefined;
  }

  /**
   * Runs `fn` on the member's engine. An S9 404 ends the row `unknown_session`; any other
   * engine or pod failure is `request_failed` (T4-c1), never a 500.
   */
  async #engineCall(
    row: RemoteSessionRow,
    fn: (e: Engine) => Promise<unknown>,
    ctx?: PassCtx,
  ): Promise<Refusal | undefined> {
    try {
      await fn(await (ctx?.engine() ?? this.#engine(row.user_id)));
      return undefined;
    } catch (e) {
      if (isGone(e)) {
        await this.#toError(row, "unknown_session", UNKNOWN.message as string);
        return UNKNOWN;
      }
      if (e instanceof EngineError) {
        if (ctx && (e.code === "timeout" || e.code === "pod_unreachable"))
          ctx.down = true;
        return REQUEST_FAILED;
      }
      throw e;
    }
  }

  async #engine(userId: string): Promise<Engine> {
    const ws = await workspaceRow(this.deps.db, userId);
    // No row: engineFor logs and throws workspace_unavailable.
    return engineFor(this.deps, userId, ws?.slug ?? "", {
      timeoutMs: this.opts.timeoutMs,
    });
  }

  /** S15: one detached `ensure` per member; its result moves the rows, and it never rejects. */
  #wake(userId: string): void {
    if (this.#ensuring.has(userId)) return;
    // From a then, so even a synchronous throw settles after the map holds `run`.
    const run = Promise.resolve().then(async () => {
      try {
        const { state } = await this.deps.workspaces.ensure(userId);
        if (state === "revoked") await this.endOnAccessEnd(userId);
        if (state === "full")
          await this.deps.db.kysely
            .updateTable("app.remote_sessions")
            .set((eb) => ({
              ...errorSet(this.#now(), "workspace_full", FULL_MESSAGE),
              version: eb("version", "+", 1),
            }))
            .where("user_id", "=", userId)
            .where("target", "=", "cloud")
            .where("queued_text", "is not", null)
            .execute();
      } catch (e) {
        // The row is left to S7's deadline.
        this.deps.log(`remote-sessions: ensure ${errName(e)}`);
      } finally {
        this.#ensuring.delete(userId);
      }
    });
    this.#ensuring.set(userId, run);
  }

  /** Moves the row to `error` from one of `from` (any state but a terminal one when omitted). */
  async #toError(
    row: RemoteSessionRow,
    code: string,
    message: string,
    from?: readonly RemoteSessionRow["state"][],
  ): Promise<void> {
    let q = this.deps.db.kysely
      .updateTable("app.remote_sessions")
      .set((eb) => ({
        ...errorSet(this.#now(), code, message),
        version: eb("version", "+", 1),
      }))
      .where("id", "=", row.id);
    q =
      from === undefined
        ? q.where((eb) =>
            eb.or([
              eb("state", "!=", "error"),
              eb("error_code", "not in", ["unknown_session", "revoked"]),
            ]),
          )
        : q.where("state", "in", from);
    await q.execute();
  }

  #now(): Date {
    return new Date(this.deps.now());
  }
}

const isOpen = (r: RemoteSessionRow) =>
  (OPEN as readonly string[]).includes(r.state) || r.queued_text !== null;

function sendRefusal(
  r: RemoteSessionRow,
  messageId: string,
): ActionResult<{ messageId: string; alreadyPresent: true }> | undefined {
  if (messageId === r.last_message_id || messageId === r.queued_message_id)
    return { messageId, alreadyPresent: true };
  if (isTerminal(r)) return UNKNOWN;
  // Safe without the lock: only deliverLocked's last write and a move to error clear the queue.
  if (r.queued_text !== null) return SESSION_STARTING;
  return undefined;
}

type Idle = Extract<EngineMessage, { type: "idle" }>;

/**
 * S16 on a newest-first page: the idle message newer than the row's last prompt, undefined
 * while its turn has not ended. When the prompt is on neither page (a long turn), an idle
 * message from after the delivery ends it (FR-I1); "lost" when there is none.
 */
async function turnEnd(
  e: Engine,
  row: RemoteSessionRow,
  page: EngineMessage[],
): Promise<Idle | "lost" | undefined> {
  const find = (msgs: EngineMessage[]) =>
    msgs.findIndex((m) => m?.id === row.last_message_id);
  let msgs = page;
  let i = find(msgs);
  if (i < 0) {
    msgs = await e.messages(row.id, 100);
    i = find(msgs);
  }
  if (i < 0) {
    const since = (row.delivered_at?.getTime() ?? Infinity) - CLOCK_SKEW;
    const late = msgs.some(
      (m) =>
        m?.type === "idle" &&
        typeof m.time?.created === "number" &&
        m.time.created >= since,
    );
    return late ? ended(msgs) : "lost";
  }
  return ended(msgs.slice(0, i));
}

/** D45: an assistant message newer than the idle is the root that a helper's result woke. */
function ended(newestFirst: EngineMessage[]): Idle | undefined {
  const m = newestFirst.find(
    (m) => m?.type === "idle" || m?.type === "assistant",
  );
  return m?.type === "idle" ? m : undefined;
}

/**
 * S16 as amended by D45: no helper is live, the inbox is empty and a fresh `active` read
 * doesn't hold the root. A job whose session died in an engine restart isn't live.
 * A failed read throws, so the row stays running until a clean pass.
 */
async function workDone(
  e: Engine,
  sid: string,
  jobs: EngineJob[],
): Promise<boolean> {
  const [inbox, active] = await Promise.all([e.inbox(sid), e.active()]);
  return (
    inbox === 0 &&
    !active.has(sid) &&
    !jobs.some(
      (j) => j.childSessionID !== undefined && active.has(j.childSessionID),
    )
  );
}

/** `pass` every 3 s, never overlapping; returns its stop. */
export function startRemoteSessionLoop(
  s: RemoteSessions,
  log: (line: string) => void,
): () => void {
  return startPassLoop(() => s.pass(), 3_000, "remote-sessions", log);
}

/** FR-I3: a request that doesn't parse is left out, so it can't break the row's write. */
async function sessionPending(
  e: Engine,
  sid: string,
): Promise<EnginePending[]> {
  const [perms, forms] = await Promise.all([e.permissions(sid), e.forms(sid)]);
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  return [
    ...list(perms).map((p) => pendingOf("permission", p)),
    ...list(forms).map((f) => pendingOf("question", f)),
  ].filter((p) => p !== null);
}

/** A failed read counts as no helpers, so the root is still interrupted. */
const jobsOf = (e: Engine, sid: string): Promise<EngineJob[]> =>
  e.runningJobs(sid).catch(() => []);

/** Null when the read failed; a timeout or an unreachable pod throws, so the pass skips the member (F14). */
const jobsRead = (e: Engine, sid: string): Promise<EngineJob[] | null> =>
  e.runningJobs(sid).catch((err: unknown) => {
    if (
      !(err instanceof EngineError) ||
      err.code === "timeout" ||
      err.code === "pod_unreachable"
    )
      throw err;
    return null;
  });

/** The helper sessions among `sid`'s jobs, once each. */
const helpers = (jobs: EngineJob[], sid: string): string[] => [
  ...new Set(
    jobs.flatMap((j) =>
      j.childSessionID === undefined || j.childSessionID === sid
        ? []
        : [j.childSessionID],
    ),
  ),
];

/**
 * Interrupts each helper, then `sid`, so no helper's result wakes it after. A helper that
 * can't be interrupted, or a failed job read, is left; only the root's failure throws.
 */
async function interruptTree(e: Engine, sid: string): Promise<void> {
  const jobs = await jobsOf(e, sid);
  await Promise.allSettled(helpers(jobs, sid).map((c) => e.interrupt(c)));
  await e.interrupt(sid);
}

/**
 * FR-I4: the root's requests, then each helper's tagged with its session. Only the root read
 * may throw (and end the row). A helper that can't be read keeps its entries from `prev`, as do
 * all helpers when `jobs` is null, so a failed read neither drops a request nor restarts its
 * clock (S13); a gone helper's are dropped.
 */
async function podPending(
  e: Engine,
  sid: string,
  jobs: EngineJob[] | null,
  prev: EnginePending[] | null,
): Promise<EnginePending[]> {
  const kept = (c?: string) =>
    (prev ?? []).filter(
      (p) => p.sid !== undefined && (c === undefined || p.sid === c),
    );
  const root = await sessionPending(e, sid);
  if (jobs === null) return [...root, ...kept()].slice(0, PENDING_MAX);
  const read = await Promise.all(
    helpers(jobs, sid).map((c) =>
      sessionPending(e, c).then(
        (list) => list.map((p) => ({ ...p, sid: c })),
        (err: unknown) => (isGone(err) ? [] : kept(c)),
      ),
    ),
  );
  return [...root, ...read.flat()].slice(0, PENDING_MAX);
}

/** True when the request was already answered; a refusal when the answer can't be sent. */
async function replyTo(
  e: Engine,
  sid: string,
  p: EnginePending,
  a: RemoteSessionAnswer,
): Promise<boolean | Refusal> {
  if (p.kind === "permission") {
    if (a.kind === "question")
      return {
        error: "invalid_answer",
        message: ANSWER_REFUSED.invalid_answer,
      };
    const decision = a.kind === "dismiss" ? "reject" : a.decision;
    try {
      await e.replyPermission(sid, p.id, decision);
      return false;
    } catch (err) {
      // A 404 means already answered only once the pod no longer lists the request.
      if (
        err instanceof EngineError &&
        err.status === 404 &&
        !(await e.pendingPermissionIds()).has(p.id)
      )
        return true;
      throw err;
    }
  }
  if (a.kind === "permission")
    return { error: "invalid_answer", message: ANSWER_REFUSED.invalid_answer };
  if (a.kind === "dismiss")
    return (await e.rejectForm(sid, p.id)) === "settled";
  const f = formAnswer(p, a.answers);
  if (!f.ok) return { error: f.code, message: ANSWER_REFUSED[f.code] };
  return (await e.replyForm(sid, p.id, f.answer)) === "settled";
}
