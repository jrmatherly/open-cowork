import type { Run } from "../automations/member-view.js";
import { OCW_DESKTOP_PROVIDER_ID } from "../models/offered.js";
import type { DesktopRunRow } from "./runs.js";

/** The client's limit for the ids in a thread; the desktop may report longer ones. */
const ID_MAX = 160;
const ms = (d: Date | null) => d?.getTime() ?? null;

/** One desktop run as the client's run. */
export function desktopRunView(r: DesktopRunRow): Run {
  const inThread = (id: string | null) =>
    id !== null && id.length <= ID_MAX ? id : null;
  const nativeThreadId = inThread(r.session_id);
  return {
    id: r.id,
    automationId: r.automation_id,
    revisionId: r.revision_id,
    trigger: r.trigger,
    scheduledFor: ms(r.scheduled_for),
    idempotencyKey: r.id,
    status: r.status,
    leaseOwner: null,
    leaseExpiresAt: null,
    heartbeatAt: null,
    // The client reads a skipped run with no attempt and no start as missed.
    attemptCount: r.started_at === null ? 0 : 1,
    executionTarget: "desktop",
    executionThread:
      nativeThreadId === null
        ? null
        : {
            id: r.id,
            threadKind: "automation",
            executionLocation: "desktop",
            automationId: r.automation_id,
            automationRunId: r.id,
            engineKind: "opencode",
            nativeThreadId,
            workspaceId: inThread(r.workspace_id),
          },
    providerId: r.model_provider ?? OCW_DESKTOP_PROVIDER_ID,
    modelId: r.model,
    modelVariant: r.model_variant,
    startedAt: ms(r.started_at),
    finishedAt: ms(r.finished_at),
    error:
      r.error_code === null
        ? null
        : {
            code: r.error_code,
            message: r.error_message ?? "The run did not finish.",
            retryable: false,
          },
    resultSummary: r.result_summary,
    usage: {
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      costMicros: null,
    },
    createdAt: r.created_at.getTime(),
    updatedAt: (
      r.finished_at ??
      r.last_beat_at ??
      r.started_at ??
      r.created_at
    ).getTime(),
  };
}

/** The one event we keep: the connection the page offers to fix. */
export const desktopRunEvents = (r: DesktopRunRow) =>
  r.connection === null
    ? []
    : [
        {
          id: `${r.id}_1`,
          runId: r.id,
          attempt: 1,
          sequence: 1,
          type: "warning" as const,
          payload: r.connection,
          createdAt: (r.finished_at ?? r.created_at).getTime(),
        },
      ];
