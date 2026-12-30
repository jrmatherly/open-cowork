import { randomUUID } from "node:crypto";
import type { V1CronJob, V1Job } from "@kubernetes/client-node";
import { type Config, type Db, type Tx, withTx } from "@open-cowork/core";
import { auditedWrite } from "../admin/audit-write.js";
import { agentById } from "../agents/agent-row.js";
import { agentOverBudget } from "../agents/spend.js";
import { agentBlockScopes } from "../agents/tool-scopes.js";
import { stopRuns } from "../desktop-automations/stop-runs.js";
import { HttpError } from "../http/errors.js";
import { accessOf } from "../identity/access.js";
import { grantableBackends } from "../mcp/policy/versions.js";
import { revokeWorkloadTokens } from "../mcp/tokens.js";
import { UpstreamUnavailable } from "../models/errors.js";
import type { LlmKeyService } from "../models/llm-keys.js";
import { withUserLock } from "../workspaces/lock.js";
import type { AutomationCluster } from "./k8s.js";
import { expressible } from "./member-schedule.js";
import type { MemberRow } from "./member-view.js";
import {
  cronJobHash,
  objectName,
  renderCronJob,
  renderSecret,
  secretInputsHash,
} from "./render.js";
import {
  type AutomationInput,
  type AutomationRow,
  CLOUD_DEADLINE_SECONDS,
  DESKTOP_DEADLINE_SECONDS,
  nextRunAt,
  type Placement,
  validateAutomation,
} from "./schema.js";
import { mintAutomationToken } from "./tokens.js";

export type Actor = { userId: string; ip?: string };

/** Refuses the row as it is under the lock, so a move between a route's own read and the write cannot slip past. */
type Guard = {
  refuseArchived?: boolean;
  check?: (a: AutomationRow) => Promise<void> | void;
};

export type AutomationDeps = {
  db: Db;
  config: Config;
  cluster: AutomationCluster;
  keys: Pick<LlmKeyService, "ensureKey" | "getActiveKeyPlaintext">;
  offered: () => Promise<string[]>;
  now: () => number;
  log: (line: string) => void;
};

export type AutomationView = {
  id: string;
  name: string;
  ownerUserId: string;
  ownerEmail: string;
  schedule: string;
  timeZone: string;
  model: string;
  enabled: boolean;
  activeDeadlineSeconds: number;
  status: AutomationRow["status"];
  statusReason: string | null;
  nextRunAt: string | null;
  promptPreview: string;
  /** Always true for a desktop row. For a cloud one, false until a create's first apply lands. Nothing resets it, so a later failed apply or an out-of-band CronJob delete leaves it true. */
  applied: boolean;
  archivedAt: string | null;
  executionTarget: "cloud" | "desktop";
};
export type AutomationDetail = AutomationView & { prompt: string };

export type RunView = {
  jobName: string;
  trigger: "schedule" | "manual";
  startedAt: string | null;
  finishedAt: string | null;
  status: "running" | "succeeded" | "failed" | "deadline_exceeded";
};

export const LOG_BYTES = 65_536;
export const TOKEN_MARGIN_MS = 24 * 3600_000;
const MANUAL = "cronjob.kubernetes.io/instantiate";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const notFound = () => new HttpError(404, "not_found");
export const archived = () =>
  new HttpError(409, "automation_archived", "Restore this automation first.");

export const notRunnable = (status: AutomationRow["status"]) =>
  new HttpError(
    409,
    "automation_not_runnable",
    "This automation is paused until its problem is fixed.",
    { status },
  );
export const alreadyRunning = () =>
  new HttpError(
    409,
    "already_running",
    "A run of this automation is still in progress.",
  );
/** The caller acted on the row as it was before another session moved or edited it. */
export const changed = () =>
  new HttpError(
    409,
    "automation_changed",
    "This automation was just changed. Reload, then try again.",
  );

/** D90 rule 3: an administrator never changes or starts what runs on a member's computer. */
export const onAComputer = () =>
  new HttpError(
    409,
    "desktop_automation",
    "This automation runs on a member's computer. You can only pause or delete it here.",
  );

const isUniqueViolation = (e: unknown) =>
  typeof e === "object" && e !== null && "code" in e && e.code === "23505";

/** Every mint, render and apply for one automation runs under this lock. */
export const withAutomationLock = <T>(id: string, fn: () => Promise<T>) =>
  withUserLock(`automation:${id}`, fn);

const iso = (d: Date | undefined) => (d ? new Date(d).toISOString() : null);

/** Only final conditions count: `FailureTarget` and `SuccessCriteriaMet` are still running. */
export function runView(j: V1Job): RunView {
  const final = j.status?.conditions?.find(
    (c) =>
      c.status === "True" && (c.type === "Complete" || c.type === "Failed"),
  );
  return {
    jobName: j.metadata?.name ?? "",
    trigger:
      j.metadata?.annotations?.[MANUAL] === "manual" ? "manual" : "schedule",
    startedAt: iso(j.status?.startTime),
    finishedAt: final
      ? iso(j.status?.completionTime ?? final.lastTransitionTime)
      : null,
    status:
      final === undefined
        ? "running"
        : final.type === "Complete"
          ? "succeeded"
          : final.reason === "DeadlineExceeded"
            ? "deadline_exceeded"
            : "failed",
  };
}

/** A Job from the CronJob's template, as `kubectl create job --from=cronjob/<name>` builds it. */
function manualJob(cj: V1CronJob, name: string): V1Job {
  const t = cj.spec?.jobTemplate;
  const uid = cj.metadata?.uid;
  if (!uid) throw new Error("CronJob has no uid");
  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: {
      name,
      namespace: cj.metadata?.namespace,
      labels: { ...t?.metadata?.labels },
      annotations: { ...t?.metadata?.annotations, [MANUAL]: "manual" },
      // No blockOwnerDeletion: it would need cronjobs/finalizers.
      ownerReferences: [
        {
          apiVersion: "batch/v1",
          kind: "CronJob",
          name: cj.metadata?.name ?? "",
          uid,
          controller: true,
        },
      ],
    },
    spec: t?.spec,
  };
}

const placementOf = (a: AutomationRow): Placement =>
  a.execution_target === "desktop" && a.runner_ref !== null
    ? {
        target: "desktop",
        runnerRef: a.runner_ref,
        workspaceId: a.workspace_id,
        modelProvider: a.model_provider,
        modelVariant: a.model_variant,
      }
    : { target: "cloud" };

const placementColumns = (p: Placement | undefined) =>
  p?.target === "desktop"
    ? {
        execution_target: "desktop" as const,
        runner_ref: p.runnerRef,
        workspace_id: p.workspaceId,
        model_provider: p.modelProvider,
        model_variant: p.modelVariant,
      }
    : {
        execution_target: "cloud" as const,
        runner_ref: null,
        workspace_id: null,
        model_provider: null,
        model_variant: null,
      };

const toRow = (r: AutomationRow): AutomationRow => ({
  id: r.id,
  user_id: r.user_id,
  name: r.name,
  cron: r.cron,
  tz: r.tz,
  prompt: r.prompt,
  model: r.model,
  enabled: r.enabled,
  active_deadline_seconds: r.active_deadline_seconds,
  status: r.status,
  mcp_token_id: r.mcp_token_id,
  agent_id: r.agent_id,
  ...placementColumns(placementOf(r)),
  next_due_at: r.next_due_at,
});

const inputOf = (a: AutomationRow): AutomationInput => ({
  name: a.name,
  schedule: a.cron,
  timeZone: a.tz,
  prompt: a.prompt,
  model: a.model,
  enabled: a.enabled,
  activeDeadlineSeconds: a.active_deadline_seconds,
  ownerUserId: a.user_id,
  placement: placementOf(a),
});

export class AutomationService {
  constructor(private readonly deps: AutomationDeps) {}

  /** The org's offered model ids, as this service validates them. */
  offered(): Promise<string[]> {
    return this.deps.offered();
  }

  async create(input: AutomationInput, actor: Actor): Promise<AutomationView> {
    const { db, config } = this.deps;
    await this.#requireMember(input.ownerUserId);
    const v = await this.#validate(input);
    const taken = await db.kysely
      .selectFrom("app.automations")
      .select("id")
      .where("org_id", "=", config.org.id)
      .where("name", "=", v.name)
      .executeTakeFirst();
    if (taken) throw new HttpError(409, "name_taken");
    const desktop = v.placement?.target === "desktop";
    const a: AutomationRow = {
      id: randomUUID(),
      user_id: v.ownerUserId,
      name: v.name,
      cron: v.schedule,
      tz: v.timeZone,
      prompt: v.prompt,
      model: v.model,
      enabled: v.enabled,
      active_deadline_seconds: desktop
        ? DESKTOP_DEADLINE_SECONDS
        : v.activeDeadlineSeconds,
      status: "ok",
      mcp_token_id: null,
      agent_id: v.agentId ?? null,
      ...placementColumns(v.placement),
      next_due_at: desktop && v.enabled ? this.#next(v) : null,
    };
    await withAutomationLock(a.id, async () => {
      const modelKey = desktop ? null : await this.#modelKey(v.ownerUserId);
      await this.#write(
        actor,
        "automation.create",
        a.id,
        {
          name: a.name,
          ownerUserId: a.user_id,
          ...(desktop ? { executionTarget: "desktop" } : {}),
        },
        (trx) =>
          trx
            .insertInto("app.automations")
            .values({
              ...a,
              title: v.title ?? null,
              org_id: config.org.id,
              cronjob_name: objectName(a),
              created_by: actor.userId,
            })
            .execute()
            .catch((e: unknown) => {
              // A create of the same name that passed the check above first.
              throw isUniqueViolation(e) ? new HttpError(409, "name_taken") : e;
            }),
      );
      // The row has committed, so a 500 here would hide it; its null rendered_hash makes reconcile apply it.
      await this.#applyLater(a, modelKey);
    });
    return this.get(a.id);
  }

  /**
   * `name` and `ownerUserId` never change: a new name moves `objectName`, and a new owner would leave the old owner's tokens live.
   * `refuseArchived` (member routes, S6): 409 automation_archived, checked under the lock so an archive cannot slip in between.
   */
  update(
    id: string,
    patch: Partial<AutomationInput>,
    actor: Actor,
    opts: Guard = {},
  ): Promise<AutomationView> {
    return withAutomationLock(id, async () => {
      const [a, archivedAt] = await this.#read(id);
      if (opts.refuseArchived && archivedAt !== null) throw archived();
      await opts.check?.(a);
      if (
        (patch.name !== undefined && patch.name !== a.name) ||
        (patch.ownerUserId !== undefined && patch.ownerUserId !== a.user_id)
      )
        throw new HttpError(
          400,
          "invalid_request",
          "name and ownerUserId cannot change",
        );
      await this.#requireMember(a.user_id);
      const given = Object.fromEntries(
        Object.entries(patch).filter(([, x]) => x !== undefined),
      );
      // The stored model stays valid after the org stops offering it, so the automation can still be edited.
      const v = await this.#validate(
        { ...inputOf(a), ...given },
        a.model_provider === null ? a.model : undefined,
        // Stopping what runs on a computer must work through any outage.
        a.execution_target === "desktop" &&
          given.enabled === false &&
          Object.keys(given).length === 1
          ? []
          : undefined,
      );
      const next = placementColumns(v.placement);
      const was = a.execution_target === "desktop";
      const desktop = next.execution_target === "desktop";
      const moved = was !== desktop;
      const modelKey = desktop ? null : await this.#modelKey(a.user_id);
      const now = new Date(this.deps.now());
      const newModel =
        v.model !== a.model || next.model_provider !== a.model_provider;
      const newTimes =
        moved ||
        v.schedule !== a.cron ||
        v.timeZone !== a.tz ||
        v.enabled !== a.enabled;
      await this.#write(
        actor,
        "automation.update",
        id,
        {
          fields: Object.keys(given),
          ...(moved ? { executionTarget: next.execution_target } : {}),
        },
        async (trx) => {
          if (moved && desktop)
            await revokeWorkloadTokens(
              trx,
              { kind: "automation", subjectRef: id },
              now,
            );
          await trx
            .updateTable("app.automations")
            .set({
              cron: v.schedule,
              tz: v.timeZone,
              prompt: v.prompt,
              model: v.model,
              enabled: v.enabled,
              active_deadline_seconds: desktop
                ? DESKTOP_DEADLINE_SECONDS
                : moved
                  ? CLOUD_DEADLINE_SECONDS
                  : v.activeDeadlineSeconds,
              updated_at: now,
              ...next,
              // The clock moves `next_due_at` on by itself, so an edit that leaves the times alone does too.
              ...(newTimes
                ? {
                    next_due_at: desktop && v.enabled ? this.#next(v) : null,
                  }
                : {}),
              // Not null, so `applyLocked` deletes whatever the cluster holds, also after a first apply that failed halfway.
              ...(moved && desktop ? { rendered_hash: "." } : {}),
              ...(v.title !== undefined ? { title: v.title } : {}),
              // An enabled row is never archived (S6).
              ...(v.enabled ? { archived_at: null } : {}),
              // Member, key and an offered model are checked above, so a new model resumes at once.
              ...((a.status === "invalid_model" && newModel) ||
              // A desktop row needs no key.
              (desktop && a.status === "suspended_no_key")
                ? { status: "ok" as const, status_reason: null }
                : {}),
            })
            .where("id", "=", id)
            .execute();
          // After the row's own update, as the clock locks them, or the two could deadlock.
          if (was && (moved || (a.enabled && !v.enabled)))
            await stopRuns(trx, id, now, { running: moved });
        },
      );
      // The row has committed and a move has stopped its runs, so a 500 here would hide that; reconcile repeats what failed.
      if (desktop || moved) await this.#applyLater(a, modelKey);
      else await this.applyLocked(a, modelKey);
      return this.get(id);
    });
  }

  /** S6: suspends the CronJob and keeps the row, its Secret and its Jobs. A no-op when already archived. */
  archive(id: string, actor: Actor): Promise<void> {
    return withAutomationLock(id, async () => {
      const [a, archivedAt] = await this.#read(id);
      if (archivedAt !== null) return;
      const now = new Date(this.deps.now());
      await this.#write(
        actor,
        "automation.archive",
        id,
        { name: a.name },
        async (trx) => {
          // An archived row cannot run, so its Secret's MCP token goes now; activate mints a new one.
          await revokeWorkloadTokens(
            trx,
            { kind: "automation", subjectRef: id },
            now,
          );
          await trx
            .updateTable("app.automations")
            .set({
              archived_at: now,
              enabled: false,
              next_due_at: null,
              updated_at: now,
            })
            .where("id", "=", id)
            .execute();
          await stopRuns(trx, id, now, { running: true });
        },
      );
      // The row has committed, so a 500 here would hide the archive; its stale rendered_hash makes reconcile suspend the CronJob.
      await this.#applyLater(a, null);
    });
  }

  /** S6: clears `archived_at`; the row stays disabled. A no-op when not archived. */
  restore(id: string, actor: Actor, opts: Guard = {}): Promise<void> {
    return withAutomationLock(id, async () => {
      const [a, archivedAt] = await this.#read(id);
      if (archivedAt === null) return;
      await opts.check?.(a);
      await this.#write(
        actor,
        "automation.restore",
        id,
        { name: a.name },
        (trx) =>
          trx
            .updateTable("app.automations")
            .set({ archived_at: null, updated_at: new Date(this.deps.now()) })
            .where("id", "=", id)
            .execute(),
      );
    });
  }

  remove(id: string, actor: Actor): Promise<void> {
    const { db, cluster } = this.deps;
    return withAutomationLock(id, async () => {
      const a = await this.row(id);
      // Disabled first: a failed cluster delete keeps the row for a retry, and the background loops never re-mint a disabled row.
      await withTx(db, async (trx) => {
        await revokeWorkloadTokens(
          trx,
          { kind: "automation", subjectRef: id },
          new Date(this.deps.now()),
        );
        await trx
          .updateTable("app.automations")
          .set({ enabled: false, next_due_at: null })
          .where("id", "=", id)
          .execute();
        await stopRuns(trx, id, new Date(this.deps.now()), { running: true });
      });
      let failed: { e: unknown } | undefined;
      try {
        if (a.execution_target === "desktop") await this.applyLocked(a, null);
        else {
          for (const j of await cluster.listJobs(id))
            await cluster.deleteJob(j.metadata?.name ?? "");
          await cluster.deleteAll(objectName(a));
        }
      } catch (e) {
        failed = { e };
      }
      await this.#write(
        actor,
        "automation.remove",
        id,
        { name: a.name },
        (trx) => {
          if (failed !== undefined) throw failed.e;
          return trx
            .deleteFrom("app.automations")
            .where("id", "=", id)
            .execute();
        },
      );
    });
  }

  /** `refuseArchived` as in `update`. */
  runNow(
    id: string,
    actor: Actor,
    opts: Guard = {},
  ): Promise<{ jobName: string; job: V1Job }> {
    const { cluster } = this.deps;
    return withAutomationLock(id, async () => {
      const [a, archivedAt] = await this.#read(id);
      if (opts.refuseArchived && archivedAt !== null) throw archived();
      await opts.check?.(a);
      if (a.execution_target === "desktop") throw onAComputer();
      await this.#requireMember(a.user_id);
      // The budget is checked live: the stored status waits for the next reconcile pass.
      let status = a.status;
      if (
        a.agent_id !== null &&
        (status === "ok" || status === "suspended_over_budget")
      ) {
        const over = await agentOverBudget(
          this.deps.db,
          a.agent_id,
          new Date(this.deps.now()),
        );
        if (over) status = "suspended_over_budget";
        else if (status === "suspended_over_budget") {
          // Reconcile checks the budget last, so this row passed every other check: resume it as the next pass would.
          await this.deps.db.kysely
            .updateTable("app.automations")
            .set({ status: "ok", status_reason: null })
            .where("id", "=", id)
            .execute();
          status = "ok";
        }
      }
      if (status !== "ok") throw notRunnable(status);
      // The CronJob's Forbid does not cover manual Jobs.
      if (
        (await cluster.listJobs(id)).some(
          (j) => runView(j).status === "running",
        )
      )
        throw alreadyRunning();
      await this.applyLocked(a, await this.#modelKey(a.user_id));
      const cj = await cluster.getCronJob(objectName(a));
      if (cj === null) throw notFound();
      const jobName = `${objectName(a)}-m${this.deps.now().toString(36)}`;
      const job = await cluster.createJob(manualJob(cj, jobName));
      await this.#write(
        actor,
        "automation.run",
        id,
        { jobName },
        async () => {},
      );
      return { jobName, job };
    });
  }

  /** S7: deletes a running Job of this automation; a finished one is left alone. `job` is the Job as read before the delete. */
  cancelRun(
    id: string,
    jobName: string,
    actor: Actor,
  ): Promise<{ job: V1Job; cancelled: boolean }> {
    const { cluster } = this.deps;
    return withAutomationLock(id, async () => {
      await this.row(id);
      const job = (await cluster.listJobs(id)).find(
        (j) => j.metadata?.name === jobName,
      );
      if (job === undefined) throw notFound();
      if (runView(job).status !== "running") return { job, cancelled: false };
      // Already being deleted: a repeat cancel neither deletes nor audits again.
      if (job.metadata?.deletionTimestamp) return { job, cancelled: true };
      await cluster.deleteJob(jobName, "Foreground");
      await this.#write(
        actor,
        "automation.run_cancel",
        id,
        { jobName },
        async () => {},
      );
      return { job, cancelled: true };
    });
  }

  /** Pending runs first, then newest first. */
  async history(id: string): Promise<RunView[]> {
    await this.row(id);
    // ISO strings of one format order as their times do; compared by code unit, not locale.
    const key = (r: RunView) => r.startedAt ?? "\uffff";
    return (await this.deps.cluster.listJobs(id))
      .map(runView)
      .sort((x, y) => (key(x) < key(y) ? 1 : key(x) > key(y) ? -1 : 0));
  }

  /** Only a Job of this automation: `jobName` comes from the caller. */
  async runLog(id: string, jobName: string): Promise<string> {
    const { cluster } = this.deps;
    await this.row(id);
    const jobs = await cluster.listJobs(id);
    if (!jobs.some((j) => j.metadata?.name === jobName)) throw notFound();
    return cluster.readLog(jobName, LOG_BYTES);
  }

  apply(a: AutomationRow, modelKey: string | null): Promise<boolean> {
    return withAutomationLock(a.id, () => this.applyLocked(a, modelKey));
  }

  /**
   * For callers holding the lock. Re-reads the row, since `a` may predate an apply that ran
   * while this call waited. Every Secret write mints: open-cowork never holds a token's plaintext.
   * A null `modelKey` (a suspension) applies the CronJob only and keeps the stored Secret hash.
   * `force` ignores the stored hashes, for objects deleted out of band.
   * True when it wrote the Secret or the CronJob.
   */
  async applyLocked(
    a: AutomationRow,
    modelKey: string | null,
    force = false,
  ): Promise<boolean> {
    const { db, config, cluster } = this.deps;
    const cur = await this.#select(a.id)
      .select("rendered_hash")
      .executeTakeFirst();
    if (cur === undefined) return false;
    let row = toRow(cur);
    if (row.execution_target === "desktop") {
      // Left from its time in the cloud.
      if (cur.rendered_hash === null) return false;
      await cluster.deleteAll(objectName(row));
      await db.kysely
        .updateTable("app.automations")
        .set({ rendered_hash: null })
        .where("id", "=", row.id)
        .execute();
      return true;
    }
    let wrote = false;
    const [cjStored, secretStored] = (
      (force ? null : cur.rendered_hash) ?? "."
    ).split(".");
    const cjHash = cronJobHash(row, config);
    // An agent's routine renders its tool blocks and the skills that are off, so an edit of either re-applies the Secret on the next pass.
    const blocks =
      modelKey !== null && row.agent_id !== null
        ? await agentBlockScopes(db, `automation:${row.id}`, [
            ...(await grantableBackends(db)),
          ])
        : [];
    const skillsOff =
      modelKey !== null && row.agent_id !== null
        ? (await agentById(db, row.agent_id))?.skills_off
        : undefined;
    let secretHash =
      modelKey === null
        ? (secretStored ?? "")
        : secretInputsHash(row, config, modelKey, blocks, skillsOff);
    if (
      modelKey !== null &&
      (secretHash !== secretStored || !(await this.#tokenGood(row)))
    ) {
      const t = await mintAutomationToken(db, row, new Date(this.deps.now()));
      row = { ...row, mcp_token_id: t.tokenId };
      secretHash = secretInputsHash(row, config, modelKey, blocks, skillsOff);
      await cluster.applySecret(
        renderSecret(row, config, modelKey, t.token, blocks, skillsOff),
      );
      wrote = true;
    }
    if (cjHash !== cjStored) {
      await cluster.applyCronJob(renderCronJob(row, config));
      wrote = true;
    }
    const next = `${cjHash}.${secretHash}`;
    if (next !== cur.rendered_hash)
      await db.kysely
        .updateTable("app.automations")
        .set({ rendered_hash: next })
        .where("id", "=", a.id)
        .execute();
    return wrote;
  }

  /** For a row that has committed: a failed apply is left to reconcile. */
  async #applyLater(a: AutomationRow, modelKey: string | null): Promise<void> {
    await this.applyLocked(a, modelKey).catch((e: unknown) =>
      this.deps.log(
        `warn: automation ${a.id} apply failed; reconcile retries ${e instanceof Error ? e.name : "unknown"}`,
      ),
    );
  }

  #next(v: AutomationInput): Date | null {
    return nextRunAt(v.schedule, v.timeZone, new Date(this.deps.now()));
  }

  async row(id: string): Promise<AutomationRow> {
    return (await this.#read(id))[0];
  }

  /** The row and its `archived_at`, in one read. */
  async #read(id: string): Promise<[AutomationRow, Date | null]> {
    if (!UUID.test(id)) throw notFound();
    const r = await this.#select(id).select("archived_at").executeTakeFirst();
    if (r === undefined) throw notFound();
    return [toRow(r), r.archived_at];
  }

  async get(id: string): Promise<AutomationDetail> {
    if (!UUID.test(id)) throw notFound();
    const r = await this.#views().where("a.id", "=", id).executeTakeFirst();
    if (r === undefined) throw notFound();
    return { ...this.#view(r), prompt: r.prompt };
  }

  async list(): Promise<AutomationView[]> {
    return (await this.#views().orderBy("a.name").execute()).map((r) =>
      this.#view(r),
    );
  }

  /** D37, S13: the caller's own row, or 404 not_found (also for a row the desktop cannot show). */
  async owned(id: string, userId: string): Promise<MemberRow> {
    if (!UUID.test(id)) throw notFound();
    const r = await this.#views()
      .where("a.id", "=", id)
      .where("a.user_id", "=", userId)
      .executeTakeFirst();
    if (r === undefined || !expressible(r)) throw notFound();
    return r;
  }

  /** Expressible rows only, archived included. */
  async listOwned(userId: string): Promise<MemberRow[]> {
    return (
      await this.#views()
        .where("a.user_id", "=", userId)
        .orderBy("a.created_at")
        .orderBy("a.id")
        .execute()
    ).filter(expressible);
  }

  #select(id: string) {
    return this.deps.db.kysely
      .selectFrom("app.automations")
      .select([
        "id",
        "user_id",
        "name",
        "cron",
        "tz",
        "prompt",
        "model",
        "enabled",
        "active_deadline_seconds",
        "status",
        "mcp_token_id",
        "agent_id",
        "execution_target",
        "runner_ref",
        "workspace_id",
        "model_provider",
        "model_variant",
        "next_due_at",
      ])
      .where("id", "=", id);
  }

  #views() {
    return this.deps.db.kysely
      .selectFrom("app.automations as a")
      .innerJoin("app.users as u", "u.id", "a.user_id")
      .selectAll("a")
      .select("u.email as owner_email");
  }

  #view(r: MemberRow & { owner_email: string }): AutomationView {
    const { config } = this.deps;
    const desktop = r.execution_target === "desktop";
    const next = desktop
      ? config.desktopAutomations && config.desktopRunners
        ? r.next_due_at
        : null
      : r.rendered_hash !== null
        ? nextRunAt(r.cron, r.tz, new Date(this.deps.now()))
        : null;
    return {
      id: r.id,
      name: r.name,
      ownerUserId: r.user_id,
      ownerEmail: r.owner_email,
      schedule: r.cron,
      timeZone: r.tz,
      model: r.model,
      enabled: r.enabled,
      activeDeadlineSeconds: r.active_deadline_seconds,
      status: r.status,
      statusReason: r.status_reason,
      nextRunAt:
        r.enabled && r.status === "ok" ? (next?.toISOString() ?? null) : null,
      promptPreview: r.prompt.slice(0, 200),
      applied: desktop || r.rendered_hash !== null,
      archivedAt: r.archived_at?.toISOString() ?? null,
      executionTarget: r.execution_target,
    };
  }

  /** The row's own token is live for another 24 h. */
  async #tokenGood(a: AutomationRow): Promise<boolean> {
    if (a.mcp_token_id === null) return false;
    const t = await this.deps.db.kysely
      .selectFrom("app.mcp_tokens")
      .select(["revoked_at", "expires_at"])
      .where("id", "=", a.mcp_token_id)
      .executeTakeFirst();
    return (
      t !== undefined &&
      t.revoked_at === null &&
      new Date(t.expires_at).getTime() > this.deps.now() + TOKEN_MARGIN_MS
    );
  }

  /** Before any key call: an unknown id is not a member either, so it never reaches an FK error. */
  async #requireMember(userId: string): Promise<void> {
    const { db, config } = this.deps;
    if ((await accessOf(db, config, userId))?.isMember !== true)
      throw new HttpError(409, "owner_not_member");
  }

  async #validate(
    input: unknown,
    keep?: string,
    known?: string[],
  ): Promise<AutomationInput> {
    const offered = known ?? (await this.deps.offered());
    const r = validateAutomation(
      input,
      keep === undefined ? offered : [...offered, keep],
    );
    if (!r.ok) throw new HttpError(400, "invalid_request", r.error.message);
    return r.value;
  }

  async #modelKey(userId: string): Promise<string> {
    const { keys } = this.deps;
    await keys.ensureKey(userId);
    // Revoked between the two calls.
    const key = await keys.getActiveKeyPlaintext(userId);
    if (key === null) throw new UpstreamUnavailable();
    return key;
  }

  /** The row write and its audit row in one transaction, or an error audit row; no key, mint or cluster call may run in `change` (PGlite hangs). */
  #write(
    actor: Actor,
    action: string,
    id: string,
    after: unknown,
    change: (trx: Tx) => Promise<unknown>,
  ): Promise<unknown> {
    return auditedWrite(
      this.deps,
      {
        actorSub: actor.userId,
        actorKind: "user",
        action,
        targetType: "automation",
        targetId: id,
        after,
        ip: actor.ip,
      },
      change,
    );
  }
}
