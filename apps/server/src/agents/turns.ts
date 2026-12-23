import { isDeepStrictEqual } from "node:util";
import { ApiException, type V1Job } from "@kubernetes/client-node";
import { type Db, withTx } from "@open-cowork/core";
import { orgDefaultModel } from "../automations/default-model.js";
import { ClaimQuotaExceeded } from "../automations/k8s.js";
import { detailOf } from "../automations/member-view.js";
import { runView } from "../automations/service.js";
import { HttpError } from "../http/errors.js";
import { grantableBackends } from "../mcp/policy/versions.js";
import {
  type MintedToken,
  mintWorkloadToken,
  revokeMcpToken,
} from "../mcp/tokens.js";
import { BudgetNotConfigured, SeatLimitError } from "../models/errors.js";
import type { LlmKeyService } from "../models/llm-keys.js";
import { startPassLoop } from "../pass-loop.js";
import { unless } from "../workspaces/kube.js";
import { withUserLock } from "../workspaces/lock.js";
import { agentById } from "./agent-row.js";
import {
  attachImages,
  deleteOldImages,
  imagePiece,
  imagesOfTurns,
  limitImageSends,
} from "./images.js";
import { readMemory } from "./memory.js";
import { type AgentDeps, liveRoutines, personOf } from "./service.js";
import {
  type AgentAccess,
  accessOfTurn,
  isMember,
  threadIds,
  threadOf,
} from "./shares.js";
import { agentMonthSpend, isOverBudget } from "./spend.js";
import { agentBlockScopes } from "./tool-scopes.js";
import {
  parseTurnOutput,
  type ToolCall,
  type TurnOutput,
  type TurnPart,
} from "./turn-output.js";
import {
  agentObjectName,
  fitMemory,
  imagePieces,
  renderAgentClaim,
  renderImageSecret,
  renderTurnJob,
  renderTurnSecret,
  TURN_CONFIG_MAX_BYTES,
  TURN_DEADLINE_SECONDS,
  turnJobName,
} from "./turn-render.js";
import type { AgentRow, TurnRow } from "./view.js";

export type TurnDeps = AgentDeps & {
  keys: Pick<LlmKeyService, "ensureKey" | "getActiveKeyPlaintext">;
  offered: () => Promise<string[]>;
  /** Files the completed calls as change requests. */
  fileRequests?: (
    agent: AgentRow,
    turn: TurnRow,
    calls: ToolCall[],
  ) => Promise<void>;
};

/** A turn with no Job past this is lost (the server restarted, or the Job was removed). */
const GRACE_MS = 60_000;
/** The Job's own deadline plus room for the pass to see its final condition. */
const OVERDUE_MS = (TURN_DEADLINE_SECONDS + 120) * 1000;
/** How many turns the chat shows. Older ones lose their images. */
const THREAD_TURNS = 50;
/** OpenCode refuses an empty message. */
const IMAGE_ONLY_PROMPT = "The person sent an image without a message.";
const AGENT_LABEL = "open-cowork.dev/agent-id";
const THREAD_LABEL = "open-cowork.dev/thread-id";
const TURN_LABEL = "open-cowork.dev/turn-id";

/** S5, S15: `turn.error` is never shown, so a refusal the member can act on is the reply. */
const REFUSALS = {
  default_model_unset:
    "I can't reply yet. Ask an administrator to set the default model in Org config.",
  key_unavailable: "I can't reply right now. Your model key is unavailable.",
  over_budget:
    "I've reached my monthly budget. I'll be back on the 1st, or raise my budget in Settings.",
  storage_quota:
    "I can't reply yet. This server has no room for another agent's conversation. Ask an administrator to remove deleted agents.",
  image_refused:
    "I couldn't use an image in this chat. The model I run on may not accept images. Try again without an image and I'll answer.",
  image_unreadable:
    "I couldn't open that image. It may be damaged. Try another copy.",
} as const;

type End = {
  status?: "succeeded" | "failed";
  error: string | null;
  reply?: string | null;
  parts?: TurnPart[];
};

const errName = (e: unknown) => (e instanceof Error ? e.name : "unknown");
const isUniqueViolation = (e: unknown) =>
  (e as { code?: unknown } | null)?.code === "23505";
/** A Job with no thread label was made before threads, so it is the owner's. */
const threadOfJob = ({ metadata }: V1Job) =>
  metadata?.labels?.[THREAD_LABEL] ?? metadata?.labels?.[AGENT_LABEL];
const partsJson = (p: TurnPart[]) => (p.length ? JSON.stringify(p) : null);

/** Runs each chat turn as one Job on its thread's session; every row write is guarded by `status = 'running'`. */
export class TurnRunner {
  constructor(private readonly deps: TurnDeps) {}

  /** The next pass sweeps even with nothing running: true at start (a restart may have left an orphan) and after a failed delete. */
  #unswept = true;

  #rows() {
    return this.deps.db.kysely.selectFrom("app.agent_turns").selectAll();
  }

  #ofThread(threadId: string) {
    // The expression both unique indexes are on.
    return this.#rows().where((eb) =>
      eb(eb.fn.coalesce("share_id", "agent_id"), "=", threadId),
    );
  }

  async #turn(id: string): Promise<TurnRow | undefined> {
    return (await this.#rows().where("id", "=", id).executeTakeFirst()) as
      | TurnRow
      | undefined;
  }

  async #withImages(turns: TurnRow[]): Promise<TurnRow[]> {
    const images = await imagesOfTurns(
      this.deps.db,
      turns.flatMap((t) => (t.image_count > 0 ? t.id : [])),
    );
    return turns.map((t) => ({ ...t, attachments: images.get(t.id) }));
  }

  /** Idempotent on (thread, clientMessageId). `started` settles when the background start has; it never rejects. */
  async send(
    a: AgentAccess,
    input: {
      clientMessageId: string;
      message: string;
      routineId?: string;
      imageIds?: string[];
    },
  ): Promise<{ turn: TurnRow; created: boolean; started: Promise<void> }> {
    const { db, log } = this.deps;
    const thread = threadOf(a);
    let turn: TurnRow;
    try {
      turn = await withTx(db, async (trx) => {
        const row = (await trx
          .insertInto("app.agent_turns")
          .values({
            agent_id: a.agent.id,
            share_id: thread.shareId,
            routine_id: input.routineId ?? null,
            client_message_id: input.clientMessageId,
            message: input.message,
            image_count: input.imageIds?.length ?? 0,
            created_at: new Date(this.deps.now()),
          })
          .returningAll()
          .executeTakeFirstOrThrow()) as TurnRow;
        await deleteOldImages(trx, thread.id, THREAD_TURNS);
        if (!input.imageIds?.length) return row;
        await limitImageSends(trx, thread.userId, row.id, this.deps.now());
        const attachments = await attachImages(
          trx,
          thread.id,
          row.id,
          input.imageIds,
        );
        return { ...row, attachments };
      });
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      // Either the resend's own row, or the one-running index refused a second turn.
      const again = (await this.#ofThread(thread.id)
        .where("client_message_id", "=", input.clientMessageId)
        .executeTakeFirst()) as TurnRow | undefined;
      if (again === undefined)
        throw new HttpError(
          409,
          "personal_agent_chat_busy",
          "This agent is still replying.",
        );
      const [turn = again] = await this.#withImages([again]);
      return { turn, created: false, started: Promise.resolve() };
    }
    const started = this.start(turn.id).catch((e: unknown) =>
      log(`error: agents start ${turn.id} ${errName(e)}`),
    );
    return { turn, created: true, started };
  }

  /** Under the thread's lock; safe to repeat for one turn. `send` calls it once, `pass` again while the turn has no Job and no token. A call while one is in flight for the turn joins it. */
  start(turnId: string): Promise<void> {
    const inFlight = this.#starting.get(turnId);
    if (inFlight !== undefined) return inFlight;
    const run = (async () => {
      const t = await this.#turn(turnId);
      if (t?.status !== "running") return;
      // shortcut: a per-process lock (workspaces/lock.ts), so the one-pod precheck is race-free only within one replica; revisit before adding a second.
      await withUserLock(`agent-turn:${t.share_id ?? t.agent_id}`, () =>
        this.#start(turnId),
      );
    })().finally(() => this.#starting.delete(turnId));
    this.#starting.set(turnId, run);
    return run;
  }

  #starting = new Map<string, Promise<void>>();

  async #start(turnId: string): Promise<void> {
    const { db, config, keys, log } = this.deps;
    const { cluster } = this.deps.automations;
    const t = await this.#turn(turnId);
    if (t?.status !== "running") return;
    const agent = await agentById(db, t.agent_id);
    const access = agent && (await accessOfTurn(this.deps, agent, t.share_id));
    // A send that raced the archive or the end of the person's access.
    if (
      agent === undefined ||
      agent.archived_at !== null ||
      access === undefined
    ) {
      await this.#end(t.id, { error: "stopped" }, false);
      return;
    }
    const thread = threadOf(access);
    const refuse = async (error: keyof typeof REFUSALS) => {
      await this.#end(t.id, { error, reply: REFUSALS[error] }, false);
    };
    const mine = turnJobName(t.id);
    let minted: MintedToken | undefined;
    try {
      // Before any key call, so a person who lost membership never reaches the seat or budget code.
      if (!(await isMember(this.deps, thread.userId)))
        return await refuse("key_unavailable");
      if (await this.#overBudget(agent, t)) return await refuse("over_budget");
      const model = await orgDefaultModel(this.deps, this.deps.offered).catch(
        (e: unknown) => {
          if (e instanceof HttpError && e.code === "default_model_unset")
            return null;
          throw e;
        },
      );
      if (model === null) return await refuse("default_model_unset");
      let key: string | null = null;
      try {
        await keys.ensureKey(thread.userId);
        key = await keys.getActiveKeyPlaintext(thread.userId);
      } catch (e) {
        if (!(e instanceof BudgetNotConfigured || e instanceof SeatLimitError))
          throw e;
        log(`warn: agents key ${thread.id} ${errName(e)}`);
      }
      if (key === null) return await refuse("key_unavailable");

      // One pod per session: a listed Job may still have a pod on the session file, finished or not.
      const jobs = (await cluster.listTurnJobs()).filter(
        (j) => threadOfJob(j) === thread.id,
      );
      if (jobs.some((j) => j.metadata?.name === mine)) return;
      if (jobs.length > 0) {
        // The one-running index makes any other turn's Job an orphan; `pass` starts this turn again once it is gone.
        for (const j of jobs)
          if (j.metadata?.deletionTimestamp === undefined)
            await this.#deleteJob(j.metadata?.name ?? "");
        return;
      }

      const live = await liveRoutines(this.deps.automations.service, agent);
      const routine = live.find((r) => r.id === t.routine_id);
      if (t.routine_id !== null && routine === undefined) {
        await this.#end(t.id, { error: "start_failed" }, false);
        return;
      }

      try {
        await cluster.createClaim(renderAgentClaim({ agent, thread }, config));
      } catch (e) {
        if (e instanceof ClaimQuotaExceeded)
          return await refuse("storage_quota");
        throw e;
      }
      const blocks = await agentBlockScopes(db, `automation:${agent.id}`, [
        ...(await grantableBackends(db)),
      ]);
      const now = new Date(this.deps.now());
      minted = await mintWorkloadToken(
        db,
        { kind: "automation", userId: thread.userId, automationId: agent.id },
        now,
      );
      const refused = await this.#imageRefused(thread.id);
      // A text turn hides the images instead of dropping them, because the clean-up can fail.
      const olderImages = !refused
        ? undefined
        : t.image_count > 0
          ? ("drop" as const)
          : ("hide" as const);
      const r = await db.kysely
        .updateTable("app.agent_turns")
        .set({
          token_id: minted.tokenId,
          text_only: olderImages === "hide",
        })
        .where("id", "=", t.id)
        .where("status", "=", "running")
        .executeTakeFirst();
      if (r.numUpdatedRows === 0n) {
        await revokeMcpToken(db, minted.tokenId, now);
        return;
      }
      const stored = (await readMemory(db, agent.id))?.notes ?? "";
      const full = {
        agent: { id: agent.id, name: agent.name, brief: agent.brief },
        thread: { id: thread.id },
        person:
          thread.shareId === null
            ? null
            : {
                name: (await personOf(db, thread.userId)).name,
                ownerName: (await personOf(db, agent.user_id)).name,
              },
        routines: live.flatMap((r) => {
          const d = detailOf(r, [], now.getTime());
          return d === null
            ? []
            : [{ id: r.id, name: r.name, state: d.automation.state }];
        }),
        turnId: t.id,
        message: routine?.prompt ?? (t.message || IMAGE_ONLY_PROMPT),
        model,
        memory: stored,
        memoryChars: stored.length,
        skillsOff: agent.skills_off,
        images: (await imagesOfTurns(db, [t.id])).get(t.id),
        olderImages,
      };
      const input = { ...full, memory: fitMemory(full, config, blocks) };
      // Never the notes.
      if (input.memory !== stored)
        log(
          `agents turn ${t.id} memory_trimmed ${input.memory.length}/${stored.length}`,
        );
      const secret = renderTurnSecret(input, config, key, minted.token, blocks);
      const bytes = Buffer.from(
        secret.data?.OPENCODE_CONFIG_CONTENT ?? "",
        "base64",
      ).length;
      // AM12: holds while the agent has fewer than about 240 routines.
      if (bytes > TURN_CONFIG_MAX_BYTES)
        log(`agents turn ${t.id} config_too_large ${bytes}`);
      await cluster.applySecret(secret);
      // AlreadyExists is this turn's own Job: the name is the turn's.
      const created = await unless(
        409,
        cluster.createJob(renderTurnJob(input, config)),
      );
      if (input.images !== undefined)
        await this.#writeImages(
          t.id,
          created ?? (await cluster.getJob(mine)),
          input.images,
        );
      // A Stop, an archive or an access end that landed outside this lock: nothing else would remove this Job.
      if ((await this.#turn(t.id))?.status !== "running") {
        await this.#deleteJob(mine);
        await revokeMcpToken(db, minted.tokenId, new Date(this.deps.now()));
      }
    } catch (e) {
      // The status tells a refused write, such as a full quota, from a cluster that did not answer.
      const status = e instanceof ApiException ? ` ${e.code}` : "";
      log(`error: agents start ${t.id} ${errName(e)}${status}`);
      if (minted !== undefined)
        await revokeMcpToken(db, minted.tokenId, new Date(this.deps.now()));
      await this.#end(t.id, { error: "start_failed", reply: null }, false);
      // Even when a Stop ended the turn first: a Job created before the throw may have a pod on the session.
      await this.#deleteJob(mine);
    }
  }

  /** The Job's pod waits for these. One piece at a time, so a message's images are never all in memory. Leaves early once the turn has ended, since the thread's next message waits for the lock. */
  async #writeImages(
    turnId: string,
    job: V1Job | null,
    images: { id: string; size: number }[],
  ): Promise<void> {
    if (job === null) throw new Error("the turn's Job is gone");
    for (const [image, { id, size }] of images.entries()) {
      if ((await this.#turn(turnId))?.status !== "running") return;
      for (let piece = 0; piece < imagePieces(size); piece++) {
        const data = await imagePiece(this.deps.db, id, piece);
        await this.deps.automations.cluster.applySecret(
          renderImageSecret(job, { image, piece, data }),
        );
      }
    }
  }

  /** Whether the thread's newest image outcome is a refusal. A refused image stays in the session and would fail every later turn. */
  async #imageRefused(threadId: string): Promise<boolean> {
    const newest = await this.#ofThread(threadId)
      .where((eb) =>
        eb.or([
          eb("error", "=", "image_refused"),
          eb.and([eb("status", "=", "succeeded"), eb("image_count", ">", 0)]),
        ]),
      )
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst();
    return newest?.error === "image_refused";
  }

  /** What a failed turn's output says about an image. A refusal goes by the error's type, because each provider words it differently; an unreadable image by OpenCode's own message. */
  async #imageError(
    t: TurnRow,
    out: TurnOutput,
  ): Promise<"image_refused" | "image_unreadable" | null> {
    if (
      t.image_count > 0 &&
      out.error?.startsWith("Image could not be decoded")
    )
      return "image_unreadable";
    if (out.errorType !== "provider.invalid-request" || t.text_only)
      return null;
    const withImage = await this.#ofThread(t.share_id ?? t.agent_id)
      .where("image_count", ">", 0)
      .limit(1)
      .executeTakeFirst();
    return withImage === undefined ? null : "image_refused";
  }

  /** The budget is the owner's, so it never ends anyone else's turn. */
  async #overBudget(agent: AgentRow, t: TurnRow): Promise<boolean> {
    if (t.share_id !== null || agent.monthly_budget_micros === null)
      return false;
    const now = new Date(this.deps.now());
    return isOverBudget(
      agent,
      await agentMonthSpend(this.deps.db, agent.id, now),
    );
  }

  /** Every turn-Job delete is Foreground: the Job stays listed until its pod is gone, and a listed Job holds back the thread's next Start. */
  async #deleteJob(name: string): Promise<void> {
    try {
      await this.deps.automations.cluster.deleteJob(name, "Foreground");
    } catch (e) {
      this.#unswept = true;
      throw e;
    }
  }

  /**
   * The one move out of `running`. Returns false when another actor finished the turn first.
   * Revokes the turn's own token (never the agent's subject: S13), then deletes its Job when `job` is set.
   */
  async #end(id: string, end: End, job: boolean): Promise<boolean> {
    const { db } = this.deps;
    const now = new Date(this.deps.now());
    const r = await db.kysely
      .updateTable("app.agent_turns")
      .set({
        status: end.status ?? "failed",
        error: end.error,
        ...(end.reply !== undefined && { reply: end.reply }),
        ...(end.parts !== undefined && { parts: partsJson(end.parts) }),
        finished_at: now,
      })
      .where("id", "=", id)
      .where("status", "=", "running")
      .returning("token_id")
      .executeTakeFirst();
    if (r === undefined) return false;
    try {
      if (r.token_id !== null) await revokeMcpToken(db, r.token_id, now);
    } finally {
      // The row has ended, so a failed delete is left to the sweep (`#deleteJob` set `#unswept`), and Stop still answers success.
      if (job)
        await this.#deleteJob(turnJobName(id)).catch((e: unknown) =>
          this.deps.log(`error: agents delete ${id} ${errName(e)}`),
        );
    }
    return true;
  }

  /** One reader pass over every running turn, after deleting orphaned turn Jobs; returns how many turns it finished. No cluster call when none runs and no delete has failed. */
  async pass(): Promise<number> {
    const running = () =>
      this.#rows().where("status", "=", "running").execute() as Promise<
        TurnRow[]
      >;
    if ((await running()).length === 0 && !this.#unswept) return 0;
    this.#unswept = false;
    const listed = await this.deps.automations.cluster.listTurnJobs();
    // Read after the list: a listed Job's turn row existed before it, so a running turn's Job is never taken for an orphan.
    const turns = await running();
    const ids = new Set(turns.map((t) => t.id));
    for (const j of listed) {
      const turn = j.metadata?.labels?.[TURN_LABEL];
      if (
        turn === undefined ||
        ids.has(turn) ||
        j.metadata?.deletionTimestamp !== undefined
      )
        continue;
      try {
        await this.#deleteJob(j.metadata?.name ?? "");
      } catch (e) {
        this.deps.log(`error: agents sweep ${turn} ${errName(e)}`);
      }
    }
    const jobs = new Map(listed.map((j) => [j.metadata?.name, j]));
    let finished = 0;
    for (const t of turns) {
      try {
        if (await this.#read(t, jobs.get(turnJobName(t.id)))) finished++;
      } catch (e) {
        this.deps.log(`error: agents pass ${t.id} ${errName(e)}`);
      }
    }
    return finished;
  }

  async #read(t: TurnRow, job: V1Job | undefined): Promise<boolean> {
    const { db, fileRequests } = this.deps;
    const agent = await agentById(db, t.agent_id);
    // A removal cut short left the turn running; the owner's own thread always has access.
    if (
      t.share_id !== null &&
      agent !== undefined &&
      (await accessOfTurn(this.deps, agent, t.share_id)) === undefined
    ) {
      await this.endThread(t.share_id);
      return true;
    }
    const age = this.deps.now() - new Date(t.created_at).getTime();
    if (job === undefined) {
      if (age > GRACE_MS)
        return this.#end(t.id, { error: "job_missing" }, true);
      // A turn that got its token is never started twice: its prompt would enter the session twice.
      if (t.token_id === null) await this.start(t.id);
      return false;
    }
    // shortcut: readLog returns the last 500 lines, so a turn with more output loses its earliest text; give turns their own log read if that shows up.
    let log: string;
    try {
      log = await this.deps.automations.cluster.readLog(
        turnJobName(t.id),
        1 << 20,
      );
    } catch (e) {
      this.deps.log(`error: agents read ${t.id} ${errName(e)}`);
      // The next pass reads again, so a passing failure never finishes a turn without its text; only the deadline ends it.
      return age > OVERDUE_MS
        ? this.#end(t.id, { error: "deadline_exceeded" }, true)
        : false;
    }
    const out = parseTurnOutput(log);
    // An empty log (the pod is gone) keeps the stored progress (S5).
    const kept =
      out.reply === null && out.parts.length === 0
        ? {}
        : { reply: out.reply, parts: out.parts };
    // Neither progress nor filing may keep the turn from its deadline or its finish below.
    try {
      if (
        "reply" in kept &&
        (out.reply !== t.reply || !isDeepStrictEqual(out.parts, t.parts ?? []))
      )
        await db.kysely
          .updateTable("app.agent_turns")
          .set({ reply: out.reply, parts: partsJson(out.parts) })
          .where("id", "=", t.id)
          .where("status", "=", "running")
          .execute();
    } catch (e) {
      this.deps.log(`error: agents progress ${t.id} ${errName(e)}`);
    }
    if (fileRequests !== undefined)
      try {
        if (agent !== undefined) await fileRequests(agent, t, out.calls);
      } catch (e) {
        this.deps.log(`error: agents requests ${t.id} ${errName(e)}`);
      }
    // D46: the text written so far stays, with the refusal after it.
    const refusal = (error: keyof typeof REFUSALS) => ({
      error,
      reply: ["reply" in kept ? out.reply : t.reply, REFUSALS[error]]
        .filter(Boolean)
        .join("\n\n"),
    });
    const view = runView(job);
    if (view.status === "running") {
      if (age > OVERDUE_MS)
        return this.#end(t.id, { error: "deadline_exceeded" }, true);
      // B3: only a turn still working is stopped; the turn whose spend crossed the budget keeps its finished reply.
      if (agent !== undefined && (await this.#overBudget(agent, t))) {
        // The Job may have finished after the list and after the log was read: the next pass ends it with its full reply.
        const now = await this.deps.automations.cluster.getJob(
          job.metadata?.name ?? "",
        );
        if (now !== null && runView(now).status !== "running") return false;
        return this.#end(t.id, refusal("over_budget"), true);
      }
      return false;
    }
    const failed = view.status !== "succeeded" || out.error !== null;
    const imageError =
      failed && view.status !== "deadline_exceeded"
        ? await this.#imageError(t, out)
        : null;
    if (imageError !== null) {
      this.deps.log(
        `agents turn ${t.id} ${imageError} ${out.errorStatus ?? ""}`.trimEnd(),
      );
      return this.#end(t.id, { ...kept, ...refusal(imageError) }, true);
    }
    return this.#end(
      t.id,
      {
        status: failed ? "failed" : "succeeded",
        error: !failed
          ? null
          : (out.error ??
            (view.status === "deadline_exceeded"
              ? "deadline_exceeded"
              : "execution_failed")),
        ...kept,
      },
      true,
    );
  }

  /** Ends every running turn of the agent, in all its threads (S6): failed "stopped", the partial reply kept. Does not take Start's lock. */
  async stop(agentId: string): Promise<void> {
    await this.#stop(
      await this.#rows()
        .where("agent_id", "=", agentId)
        .where("status", "=", "running")
        .execute(),
    );
  }

  /** `stop` for one thread. */
  async stopThread(threadId: string): Promise<void> {
    await this.#stop(
      await this.#ofThread(threadId).where("status", "=", "running").execute(),
    );
  }

  /** For a thread whose person lost access or whose agent ended: `stopThread`, then deletes the Secret, which holds their model key. The claim stays. Safe to repeat. */
  async endThread(threadId: string): Promise<void> {
    try {
      await this.stopThread(threadId);
    } finally {
      // Under Start's lock: a start in flight writes the Secret after the stop and does not take it back.
      await withUserLock(`agent-turn:${threadId}`, () =>
        this.deps.automations.cluster.deleteSecret(agentObjectName(threadId)),
      );
    }
  }

  /** `endThread` for every thread of the agent. One that fails does not skip the rest; then it throws, and a repeat finishes it. */
  async endAgent(agentId: string): Promise<void> {
    const ended = await Promise.allSettled(
      (await threadIds(this.deps.db, agentId)).map((id) =>
        this.endThread(id).catch((e: unknown) => {
          // Each by name: its Secret may still hold that person's model key.
          this.deps.log(`error: agents end thread ${id} ${errName(e)}`);
          throw e;
        }),
      ),
    );
    const failed = ended.find((r) => r.status === "rejected");
    if (failed !== undefined) throw failed.reason;
  }

  async #stop(running: { id: string }[]): Promise<void> {
    // Together, so one that throws does not keep the others running.
    await Promise.all(
      running.map((t) => this.#end(t.id, { error: "stopped" }, true)),
    );
  }

  /** The thread's newest turns, oldest first. */
  async thread(threadId: string): Promise<TurnRow[]> {
    const rows = (await this.#ofThread(threadId)
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(THREAD_TURNS)
      .execute()) as TurnRow[];
    return this.#withImages(rows.reverse());
  }
}

/**
 * The `accessRevoked` handler: the member's model key and tokens are already revoked. Ends their
 * shares of other people's agents, every thread of the agents they own, and their threads there.
 */
export function stopTurnsOnAccessEnd(
  db: Db,
  turns: TurnRunner,
  now: () => number,
  log: (line: string) => void,
): (userId: string) => Promise<void> {
  // One failure does not skip the rest.
  const each = (rows: { id: string }[], end: (id: string) => Promise<void>) =>
    Promise.all(
      rows.map(({ id }) =>
        end(id).catch((e: unknown) =>
          log(`error: agents access end ${id} ${errName(e)}`),
        ),
      ),
    );
  return async function stopAgentTurnsOnAccessEnd(userId) {
    // The rows before any stop: a send in flight cannot start, and a crash cannot leave shares that return with the person.
    const shares = await db.kysely
      .updateTable("app.agent_shares")
      .set({ removed_at: new Date(now()) })
      .where("user_id", "=", userId)
      .where("removed_at", "is", null)
      .returning("id")
      .execute();
    const agents = await db.kysely
      .selectFrom("app.personal_agents")
      .select("id")
      .where("user_id", "=", userId)
      .execute();
    await each(agents, (id) => turns.endAgent(id));
    await each(shares, (id) => turns.endThread(id));
  };
}

/** `pass` every 2 s, never overlapping; returns its stop. */
export function startAgentLoop(
  turns: TurnRunner,
  log: (line: string) => void,
): () => void {
  return startPassLoop(() => turns.pass(), 2_000, "agents", log);
}
