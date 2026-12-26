import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { type Tx, withTx } from "@open-cowork/core";
import { auditedWrite } from "../admin/audit-write.js";
import type { ServerDeps } from "../deps.js";
import { runnerHub } from "../desktop-runners/hub.js";
import { liveRunner } from "../desktop-runners/registry.js";
import type { RunnerCaller } from "../desktop-runners/tokens.js";
import type {
  CommandComplete,
  Inventory,
  Progress,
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
export type WorkItem = { kind: "remote_session_create"; commandId: string };

const MIN = 60_000;
export const COMMAND_EXPIRY_MS = 10 * MIN;
const QUEUE_MAX = 5;
const CREATES_PER_MIN = 5;
const CREATES_PER_DAY = 100;
const WORK_MAX = 20;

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
    "You've started too many tasks on your computers. Try again in a while.",
};
const BUSY: Refusal = {
  error: "desktop_busy",
  message: `That computer already has ${QUEUE_MAX} tasks waiting. Try again in a moment.`,
};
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
    24 * 60 * MIN,
  );

  constructor(private readonly deps: Omit<ServerDeps, "workspaces">) {}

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
    if (
      by.desktopSessionId !== null &&
      by.desktopSessionId === runner.session_id
    )
      return OWN_COMPUTER;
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
        {
          actorSub: userId,
          actorKind: "user",
          action: "remote_session.create",
          targetType: "remote_session",
          targetId: id,
          // Never the title: it defaults to the prompt's first line.
          after: {
            target: "desktop",
            runnerId: runner.id,
            source: by.source,
            callerSession: by.desktopSessionId,
            promptSha256: createHash("sha256")
              .update(input.prompt)
              .digest("hex"),
            promptBytes: Buffer.byteLength(input.prompt),
          },
        },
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

  /** What the computer has not claimed yet, oldest first. */
  async work(r: RunnerCaller): Promise<WorkItem[]> {
    const rows = await this.#unclaimed(r.runnerId)
      .where("queued_at", ">", this.#expired())
      .select("id")
      .orderBy("queued_at")
      .orderBy("id")
      .limit(WORK_MAX)
      .execute();
    return rows.map(({ id }) => ({
      kind: "remote_session_create",
      commandId: id,
    }));
  }

  /** Gives the command to the computer, once. */
  async claimCommand(r: RunnerCaller, commandId: string) {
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
  completeCommand(r: RunnerCaller, commandId: string, body: CommandComplete) {
    const failed = {
      id: commandId,
      status: "failed" as const,
      sessionId: null,
      workspaceId: null,
    };
    return withTx(this.deps.db, async (t) => {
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
        const { code, message } = computerError(body.error);
        await this.#set(t, commandId, errorSet(now, code, message));
        return failed;
      }
      if (body.workspaceId !== row.desktop_workspace_id)
        throw new HttpError(400, "invalid_request");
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
      const seen = {
        state: body.status,
        waiting_for: body.waitingFor ?? null,
        pending: body.pending ? [pendingFromDesktop(body.pending)] : null,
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
            waiting_since:
              body.status === "waiting" ? (row.waiting_since ?? now) : null,
            version: eb("version", "+", 1),
            updated_at: now,
          }),
        }))
        .where("id", "=", commandId)
        .execute();
    });
  }

  /** Ends the tasks their computer did not start in time; says how many. */
  async pass(): Promise<number> {
    const now = new Date(this.deps.now());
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
    return Number(numUpdatedRows);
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

  /** Commands and follow-ups the runner has not taken yet. */
  async #waiting(runnerId: string): Promise<number> {
    const [commands, requests] = await Promise.all([
      this.#unclaimed(runnerId)
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .executeTakeFirstOrThrow(),
      this.deps.db.kysely
        .selectFrom("app.remote_session_requests as q")
        .innerJoin("app.remote_sessions as s", "s.id", "q.session_id")
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .where("s.runner_id", "=", runnerId)
        .where("q.status", "=", "queued")
        .where("q.expires_at", ">", new Date(this.deps.now()))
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
    > & { pending?: null },
  ): Promise<void> {
    await t
      .updateTable("app.remote_sessions")
      .set((eb) => ({ ...values, version: eb("version", "+", 1) }))
      .where("id", "=", id)
      .execute();
  }
}

/** The computer's own words, clipped and storable. The client refuses a blank one. */
function computerError(e: Progress["error"]) {
  const code = clip(e?.code, 60).trim();
  return {
    code: code === "" || OUR_CODES.has(code) ? "desktop_error" : code,
    message:
      clip(e?.message, 2_000).trim() || "The task failed on that computer.",
  };
}
