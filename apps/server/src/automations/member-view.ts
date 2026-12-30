import type { V1Job } from "@kubernetes/client-node";
import { OCW_DESKTOP_PROVIDER_ID } from "../models/offered.js";
import {
  type ClientSchedule,
  expressible,
  scheduleOf,
} from "./member-schedule.js";
import { hashOf } from "./render.js";
import { type AutomationRow, nextRunAt } from "./schema.js";
import { type RunView, runView } from "./service.js";

/** The `app.automations` columns the desktop's view reads. */
export type MemberRow = AutomationRow & {
  org_id: string;
  title: string | null;
  archived_at: Date | null;
  status_reason: string | null;
  rendered_hash: string | null;
  created_at: Date;
  updated_at: Date;
};

/** What we say of a cloud row or run; a desktop run also carries the codes its computer may send. */
type ErrorCode =
  | "owner_membership_lost"
  | "model_access_lost"
  | "execution_runtime_unavailable"
  | "execution_failed"
  | "execution_timed_out"
  | "cancelled";

type Model = { providerId: string; modelId: string; variant: string | null };

export type Run = {
  id: string;
  automationId: string;
  revisionId: string;
  trigger: "scheduled" | "manual";
  scheduledFor: number | null;
  idempotencyKey: string;
  status:
    | "queued"
    | "running"
    | "succeeded"
    | "failed"
    | "cancelled"
    | "skipped";
  leaseOwner: null;
  leaseExpiresAt: null;
  heartbeatAt: null;
  attemptCount: 0 | 1;
  executionTarget: "cloud" | "desktop";
  /** The chat a desktop run made; a cloud run leaves none. */
  executionThread: {
    id: string;
    threadKind: "automation";
    executionLocation: "desktop";
    automationId: string;
    automationRunId: string;
    engineKind: "opencode";
    nativeThreadId: string;
    workspaceId: string | null;
  } | null;
  providerId: string;
  modelId: string;
  modelVariant: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  error: { code: string; message: string; retryable: false } | null;
  resultSummary: string | null;
  usage: {
    inputTokens: number | null;
    outputTokens: number | null;
    costMicros: null;
  };
  createdAt: number;
  updatedAt: number;
};

export type Detail = {
  automation: {
    id: string;
    organizationId: string;
    ownerMemberId: string;
    name: string;
    state: "active" | "inactive" | "needs_attention" | "archived";
    currentRevisionId: string;
    nextDueAt: number | null;
    latestRunAt: number | null;
    needsAttentionReason: {
      code: ErrorCode;
      message: string;
      occurredAt: number;
    } | null;
    createdAt: number;
    updatedAt: number;
    archivedAt: number | null;
    agentId: string | null;
  };
  revision: {
    id: string;
    automationId: string;
    version: 1;
    instructions: string;
    schedule: ClientSchedule;
    model: Model;
    action: { kind: "agent"; instructions: string; model: Model };
    executionTarget: "cloud" | "desktop";
    workspaceId?: string | null;
    maximumRuntimeMs: number;
    digest: string;
    createdAt: number;
  };
  latestRun: Run | null;
};

const MAX_RUNTIME_MS = 3_600_000;

const ATTENTION: Record<
  Exclude<AutomationRow["status"], "ok">,
  { code: ErrorCode; message: string }
> = {
  invalid_model: {
    code: "model_access_lost",
    message:
      "This automation's model is no longer offered. Edit it to use another model.",
  },
  suspended_access: {
    code: "owner_membership_lost",
    message: "Your access to this organization has ended.",
  },
  suspended_no_key: {
    code: "execution_runtime_unavailable",
    message:
      "Your model key is unavailable. It is restored automatically; ask an administrator if this lasts.",
  },
  suspended_over_budget: {
    code: "execution_runtime_unavailable",
    message: "Paused: this agent reached its monthly budget.",
  },
};

const ms = (d: Date | undefined) => (d ? new Date(d).getTime() : null);

export function revisionDigest(
  a: Pick<
    AutomationRow,
    | "prompt"
    | "cron"
    | "tz"
    | "model"
    | "active_deadline_seconds"
    | "execution_target"
    | "workspace_id"
    | "model_provider"
    | "model_variant"
  >,
): string {
  return hashOf([
    a.prompt,
    a.cron,
    a.tz,
    a.model,
    a.active_deadline_seconds,
    // A cloud row's digest stays what it was before desktop rows existed.
    ...(a.execution_target === "desktop"
      ? [a.workspace_id, a.model_provider, a.model_variant]
      : []),
  ]);
}

// The id changes exactly when the content does, so the editor re-seeds.
const idOf = (digest: string) => `rev_${digest.slice(0, 24)}`;
export const revisionId = (a: AutomationRow) => idOf(revisionDigest(a));

const modelOf = (a: MemberRow): Model => ({
  providerId: a.model_provider ?? OCW_DESKTOP_PROVIDER_ID,
  modelId: a.model,
  variant: a.model_variant,
});

const minutes = (seconds: number) => {
  const n = Math.max(1, Math.round(seconds / 60));
  return n === 1 ? "1 minute" : `${n} minutes`;
};

function errorOf(
  status: RunView["status"] | "cancelled",
  deadlineSeconds: number,
): Run["error"] {
  switch (status) {
    case "failed":
      return {
        code: "execution_failed",
        message: "The run stopped before it finished.",
        retryable: false,
      };
    case "deadline_exceeded":
      return {
        code: "execution_timed_out",
        message: `The run passed its time limit of ${minutes(deadlineSeconds)}.`,
        retryable: false,
      };
    case "cancelled":
      return {
        code: "cancelled",
        message: "The run was cancelled.",
        retryable: false,
      };
    default:
      return null;
  }
}

/** One Job as the client's run; never throws. */
export function runOf(a: MemberRow, job: V1Job): Run {
  const v = runView(job);
  // Only a run still going when its Job is deleted was cancelled; a finished Job being pruned keeps its outcome.
  const deleted =
    v.status === "running" ? ms(job.metadata?.deletionTimestamp) : null;
  const raw = deleted !== null ? "cancelled" : v.status;
  const startedAt = v.startedAt === null ? null : Date.parse(v.startedAt);
  const finishedAt =
    deleted ?? (v.finishedAt === null ? null : Date.parse(v.finishedAt));
  const createdAt = ms(job.metadata?.creationTimestamp) ?? startedAt ?? 0;
  return {
    id: v.jobName,
    automationId: a.id,
    revisionId: revisionId(a),
    trigger: v.trigger === "manual" ? "manual" : "scheduled",
    scheduledFor: null,
    idempotencyKey: v.jobName,
    status: raw === "deadline_exceeded" ? "failed" : raw,
    leaseOwner: null,
    leaseExpiresAt: null,
    heartbeatAt: null,
    attemptCount: startedAt === null ? 0 : 1,
    executionTarget: "cloud",
    executionThread: null,
    providerId: OCW_DESKTOP_PROVIDER_ID,
    modelId: a.model,
    modelVariant: null,
    startedAt,
    finishedAt,
    error: errorOf(
      raw,
      // The Job's own deadline: the row's may have changed since it ran.
      job.spec?.activeDeadlineSeconds ?? a.active_deadline_seconds,
    ),
    resultSummary: null,
    usage: { inputTokens: null, outputTokens: null, costMicros: null },
    createdAt,
    updatedAt: finishedAt ?? startedAt ?? createdAt,
  };
}

const sortKey = (j: V1Job) =>
  ms(j.status?.startTime) ?? ms(j.metadata?.creationTimestamp) ?? 0;

export function latestJob(jobs: V1Job[]): V1Job | undefined {
  return jobs.reduce<V1Job | undefined>(
    (best, j) => (best === undefined || sortKey(j) > sortKey(best) ? j : best),
    undefined,
  );
}

/** What only the server's own tables and switches know of a row's desktop side. */
export type DesktopSide = {
  /** The run on a computer that stands for it (`latestOf`). */
  latest?: Run | undefined;
  /** Whether desktop automations are on; a desktop row of a server with them off runs nowhere. */
  on: boolean;
};

const newer = (x: Run | undefined, y: Run | undefined) =>
  x === undefined || (y !== undefined && y.createdAt > x.createdAt) ? y : x;

/** Null when the client cannot express the row (no schedule kind, blank prompt). */
export function detailOf(
  a: MemberRow,
  jobs: V1Job[],
  now: number,
  desktop: DesktopSide = { on: false },
): Detail | null {
  const schedule = expressible(a) ? scheduleOf(a.cron, a.tz) : null;
  if (schedule === null) return null;
  const onDesktop = a.execution_target === "desktop";
  const attention =
    onDesktop && !desktop.on
      ? ({
          code: "execution_runtime_unavailable",
          message: "Desktop automations are turned off on this server.",
        } as const)
      : a.status === "ok"
        ? null
        : ATTENTION[a.status];
  const state =
    a.archived_at !== null
      ? "archived"
      : attention !== null
        ? "needs_attention"
        : a.enabled
          ? "active"
          : "inactive";
  const job = latestJob(jobs);
  const latest = newer(
    job === undefined ? undefined : runOf(a, job),
    desktop.latest,
  );
  const model = modelOf(a);
  const digest = revisionDigest(a);
  const id = idOf(digest);
  return {
    automation: {
      id: a.id,
      organizationId: a.org_id,
      ownerMemberId: a.user_id,
      name: a.title ?? a.name,
      state,
      currentRevisionId: id,
      nextDueAt:
        state !== "active"
          ? null
          : onDesktop
            ? (a.next_due_at?.getTime() ?? null)
            : a.rendered_hash !== null
              ? (nextRunAt(a.cron, a.tz, new Date(now))?.getTime() ?? null)
              : null,
      latestRunAt: latest?.startedAt ?? null,
      needsAttentionReason:
        attention === null
          ? null
          : { ...attention, occurredAt: a.updated_at.getTime() },
      createdAt: a.created_at.getTime(),
      updatedAt: a.updated_at.getTime(),
      archivedAt: a.archived_at?.getTime() ?? null,
      agentId: a.agent_id,
    },
    revision: {
      id,
      automationId: a.id,
      version: 1,
      instructions: a.prompt,
      schedule,
      model,
      action: { kind: "agent", instructions: a.prompt, model },
      executionTarget: a.execution_target,
      ...(onDesktop ? { workspaceId: a.workspace_id } : {}),
      maximumRuntimeMs: Math.min(
        a.active_deadline_seconds * 1000,
        MAX_RUNTIME_MS,
      ),
      digest,
      createdAt: a.updated_at.getTime(),
    },
    latestRun: latest ?? null,
  };
}

/** Jobs by their open-cowork.dev/automation-id label. */
export function jobsByAutomation(jobs: V1Job[]): Map<string, V1Job[]> {
  // An unlabelled Job lands under "", which no automation id matches.
  return Map.groupBy(
    jobs,
    (j) => j.metadata?.labels?.["open-cowork.dev/automation-id"] ?? "",
  );
}
