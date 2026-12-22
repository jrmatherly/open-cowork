// Copied from different-ai/openwork packages/types/src/automations.ts @ v0.18.79 (verbatim function bodies).
// Re-copied at v0.18.81: updateAutomationSchema. At v0.18.82: createCloudAutomationSchema.
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Only the schemas of the automation answers the server sends, the create, update and run-now bodies, the transcript parts the agent chat reuses, and the remote-session status, read, pending and answer schemas, are copied. No local stubs.
import { z } from "zod"

const idSchema = z.string().trim().min(1).max(160)
const timestampSchema = z.number().int().nonnegative()
const nullableTimestampSchema = timestampSchema.nullable()
const timezoneSchema = z.string().trim().min(1).max(120).refine((timezone) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone }).format(new Date(0))
    return true
  } catch {
    return false
  }
}, "Expected a valid IANA timezone")

export const automationStateSchema = z.enum(["active", "inactive", "needs_attention", "archived"]).meta({ ref: "AutomationState" })

export const automationRunStatusSchema = z.enum([
  "queued", "claimed", "running", "succeeded", "failed", "cancelled", "skipped",
]).meta({ ref: "AutomationRunStatus" })

export const automationRunTriggerSchema = z.enum(["scheduled", "recovery", "manual"]).meta({ ref: "AutomationRunTrigger" })

const daysOfWeekSchema = z.array(z.number().int().min(0).max(6)).min(1).max(7)
  .transform((days) => [...new Set(days)].sort((left, right) => left - right))
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6]

export const AUTOMATION_INTERVAL_MIN_HOURS = 1
export const AUTOMATION_INTERVAL_MAX_HOURS = 24

export const automationIntervalScheduleSchema = z.object({
  kind: z.literal("interval"),
  timezone: timezoneSchema,
  everyHours: z.number().int().min(AUTOMATION_INTERVAL_MIN_HOURS).max(AUTOMATION_INTERVAL_MAX_HOURS),
  daysOfWeek: daysOfWeekSchema.default(EVERY_DAY),
  startHour: z.number().int().min(0).max(23).default(0),
  endHour: z.number().int().min(1).max(24).default(24),
}).refine((schedule) => schedule.endHour > schedule.startHour, {
  message: "endHour must be after startHour",
  path: ["endHour"],
}).describe("Every everyHours hours on the hour, counted from startHour on each listed day (0 = Sunday) and stopping before endHour, in timezone. Needs the organization's every-few-hours schedules.")

export const AUTOMATION_CALENDAR_OFFSET_MAX_MINUTES = 120

export const automationCalendarScheduleSchema = z.object({
  kind: z.literal("calendar"),
  timezone: timezoneSchema,
  edge: z.enum(["start", "end"]),
  offsetMinutes: z.number().int().min(-AUTOMATION_CALENDAR_OFFSET_MAX_MINUTES).max(AUTOMATION_CALENDAR_OFFSET_MAX_MINUTES),
  rule: z.object({
    withExternalAttendees: z.boolean().default(false),
    titleIncludes: z.string().trim().min(1).max(120).optional(),
  }).strict().default({ withExternalAttendees: false }),
}).describe("Runs offsetMinutes (negative is before) from the start or end of each meeting on the owner's primary Google Calendar: timed meetings they accepted or organize, with someone else invited. Cloud Automations only; needs Google Calendar connected and the organization's before-and-after-meeting Automations.")

export const scheduledAutomationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("once"), timezone: timezoneSchema, at: timestampSchema }),
  z.object({
    kind: z.literal("daily"),
    timezone: timezoneSchema,
    hour: z.number().int().min(0).max(23),
    minute: z.number().int().min(0).max(59),
  }),
  z.object({
    kind: z.literal("weekly"),
    timezone: timezoneSchema,
    daysOfWeek: daysOfWeekSchema,
    hour: z.number().int().min(0).max(23),
    minute: z.number().int().min(0).max(59),
  }),
  automationIntervalScheduleSchema,
  automationCalendarScheduleSchema,
])

export const automationScheduleSchema = z.discriminatedUnion("kind", [
  ...scheduledAutomationSchema.options,
  z.object({ kind: z.literal("event") }).strict(),
])

export const automationModelSchema = z.object({
  providerId: idSchema,
  modelId: idSchema,
  variant: z.string().trim().min(1).max(60).nullable().optional(),
})

export const automationSavedScriptReferenceSchema = z.object({
  pluginId: idSchema,
  configObjectId: idSchema,
  configObjectVersionId: idSchema,
}).strict()

export const automationActionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("agent"),
    instructions: z.string().trim().min(1).max(100_000),
    model: automationModelSchema,
  }).strict(),
  z.object({
    kind: z.literal("saved_script"),
    script: automationSavedScriptReferenceSchema,
    input: z.unknown().optional(),
  }).strict(),
])
export type AutomationAction = z.infer<typeof automationActionSchema>

export const AUTOMATION_CLOUD_DEFAULT_MODEL = {
  providerId: "openwork-cloud",
  modelId: "default",
  providerName: "OpenWork Cloud",
  modelName: "Cloud default",
} as const

export const automationNeedsAttentionReasonSchema = z.object({
  code: z.enum([
    "owner_membership_lost",
    "model_access_lost",
    "provider_unavailable",
    "connect_access_unavailable",
    "openwork_web_access_required",
    "execution_runtime_unavailable",
  ]),
  message: z.string().trim().min(1).max(2_000),
  occurredAt: timestampSchema,
}).meta({ ref: "AutomationNeedsAttentionReason" })

export const automationSchema = z.object({
  id: idSchema,
  organizationId: idSchema,
  ownerMemberId: idSchema,
  name: z.string().trim().min(1).max(120),
  state: automationStateSchema,
  currentRevisionId: idSchema,
  nextDueAt: nullableTimestampSchema,
  latestRunAt: nullableTimestampSchema,
  latestSuccessfulRunId: idSchema.nullable().optional(),
  latestSuccessfulResult: z.unknown().optional(),
  needsAttentionReason: automationNeedsAttentionReasonSchema.nullable(),
  agentId: idSchema.nullable().optional(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  archivedAt: nullableTimestampSchema,
}).meta({ ref: "Automation" })

export const automationWorkspaceIdSchema = z.string().trim().min(1).max(240)

export const automationRevisionSchema = z.object({
  id: idSchema,
  automationId: idSchema,
  version: z.number().int().positive(),
  instructions: z.string().trim().min(1).max(100_000),
  schedule: automationScheduleSchema,
  model: automationModelSchema,
  action: automationActionSchema.optional(),
  executionTarget: z.enum(["desktop", "cloud"]).optional(),
  workspaceId: automationWorkspaceIdSchema.nullable().optional(),
  agentRevisionId: idSchema.nullable().optional(),
  maximumRuntimeMs: z.number().int().min(10_000).max(60 * 60 * 1_000),
  digest: z.string().trim().min(16).max(128),
  createdAt: timestampSchema,
}).meta({ ref: "AutomationRevision" })

export const automationErrorSchema = z.object({
  code: z.enum([
    "owner_membership_lost",
    "model_access_lost",
    "provider_unavailable",
    "connect_access_unavailable",
    "openwork_web_access_required",
    "execution_runtime_unavailable",
    "connection_action_required",
    "execution_failed",
    "execution_timed_out",
    "runner_unavailable",
    "cancelled",
    "lease_lost",
    "internal_error",
  ]),
  message: z.string().trim().min(1).max(2_000),
  retryable: z.boolean(),
}).meta({ ref: "AutomationError" })

export const automationUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  costMicros: z.number().int().nonnegative().nullable(),
}).meta({ ref: "AutomationUsage" })

export const automationExecutionThreadSchema = z.object({
  id: idSchema,
  threadKind: z.literal("automation"),
  executionLocation: z.enum(["desktop", "cloud"]),
  automationId: idSchema,
  automationRunId: idSchema,
  engineKind: idSchema,
  nativeThreadId: idSchema.nullable().optional(),
  workspaceId: idSchema.nullable().optional(),
}).meta({ ref: "AutomationExecutionThread" })

export const automationExecutionTargetSchema = z.enum(["desktop", "cloud"])

export const automationCloudTargetSchema = z.object({
  kind: z.literal("cloud"),
  available: z.boolean(),
  runtime: z.enum(["headless", "web"]).nullable(),
  cloudComputer: z.boolean(),
}).meta({ ref: "AutomationCloudTarget" })

export const automationMeetingContextSchema = z.object({
  kind: z.literal("calendar_meeting"),
  eventId: z.string().trim().min(1).max(1_024),
  title: z.string().max(300).nullable(),
  start: timestampSchema,
  end: timestampSchema,
  attendeeDomains: z.array(z.string().max(253)).max(50),
  externalAttendees: z.number().int().nonnegative(),
  link: z.string().max(2_048).nullable(),
}).meta({ ref: "AutomationMeetingContext" })

export const automationRunTriggerContextSchema = z.discriminatedUnion("kind", [automationMeetingContextSchema])
  .meta({ ref: "AutomationRunTriggerContext" })

export const automationRunSchema = z.object({
  id: idSchema,
  automationId: idSchema,
  revisionId: idSchema,
  trigger: automationRunTriggerSchema,
  scheduledFor: nullableTimestampSchema,
  idempotencyKey: z.string().trim().min(1).max(512),
  status: automationRunStatusSchema,
  leaseOwner: z.string().trim().min(1).max(240).nullable(),
  leaseExpiresAt: nullableTimestampSchema,
  heartbeatAt: nullableTimestampSchema,
  attemptCount: z.number().int().min(0).max(2),
  executionTarget: automationExecutionTargetSchema,
  executionThread: automationExecutionThreadSchema.nullable(),
  providerId: idSchema,
  modelId: idSchema,
  modelVariant: z.string().trim().min(1).max(60).nullable().default(null),
  startedAt: nullableTimestampSchema,
  finishedAt: nullableTimestampSchema,
  error: automationErrorSchema.nullable(),
  resultSummary: z.string().max(20_000).nullable(),
  codemodeReceiptId: idSchema.nullable().optional(),
  validatedResult: z.unknown().optional(),
  triggerContext: automationRunTriggerContextSchema.nullable().optional(),
  usage: automationUsageSchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
}).meta({ ref: "AutomationRun" })

export const automationRunEventTypeSchema = z.enum([
  "user", "assistant", "capability_search", "capability_execution", "usage", "warning", "terminal",
]).meta({ ref: "AutomationRunEventType" })

export const automationRunEventSchema = z.object({
  id: idSchema,
  runId: idSchema,
  attempt: z.number().int().positive(),
  sequence: z.number().int().positive(),
  type: automationRunEventTypeSchema,
  payload: z.record(z.string(), z.unknown()),
  createdAt: timestampSchema,
}).meta({ ref: "AutomationRunEvent" })

const createCloudAutomationActionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("agent"),
    instructions: z.string().trim().min(1).max(100_000),
    model: automationModelSchema.optional().describe(
      "Leave out to run on the organization's cloud model. Set it only when the person names a model.",
    ),
  }).strict(),
  z.object({
    kind: z.literal("saved_script"),
    script: automationSavedScriptReferenceSchema,
    input: z.unknown().optional(),
  }).strict(),
])

export const createCloudAutomationSchema = z.object({
  name: z.string().trim().min(1).max(120),
  schedule: automationScheduleSchema,
  action: createCloudAutomationActionSchema,
}).strict().transform((value) => {
  const action: AutomationAction = value.action.kind === "agent"
    ? { ...value.action, model: value.action.model ?? { providerId: AUTOMATION_CLOUD_DEFAULT_MODEL.providerId, modelId: AUTOMATION_CLOUD_DEFAULT_MODEL.modelId, variant: null } }
    : value.action
  return { ...value, action, executionTarget: "cloud" as const }
})

export const automationSharingSchema = z.object({
  orgWide: z.boolean(),
  memberIds: z.array(z.string()),
  teamIds: z.array(z.string()),
}).meta({ ref: "AutomationSharing" })

export const sharedAutomationSchema = z.object({
  id: z.string(),
  name: z.string(),
  sharedBy: z.object({ memberId: z.string(), name: z.string() }),
  sharedAt: z.string().datetime(),
  schedule: automationScheduleSchema,
  executionTarget: automationExecutionTargetSchema,
  action: automationActionSchema,
}).meta({ ref: "SharedAutomation" })

export const sharedAutomationListSchema = z.object({
  items: z.array(sharedAutomationSchema),
  nextCursor: z.string().nullable(),
}).meta({ ref: "SharedAutomationList" })

export const updateAutomationSchema = z.object({
  maximumRuntimeMs: automationRevisionSchema.shape.maximumRuntimeMs.optional().describe("Maximum Cloud agent run time in milliseconds, from 10 seconds to 60 minutes. Available by default on OpenWork Cloud and self-hosted deployments. Self-hosted deployments can disable runtime edits with automationHourRuntime. Omitting it preserves the saved limit."),
  name: z.string().trim().min(1).max(120).optional(),
  instructions: z.string().trim().min(1).max(100_000).optional(),
  schedule: automationScheduleSchema.optional(),
  model: automationModelSchema.optional(),
  action: automationActionSchema.optional(),
  executionTarget: automationExecutionTargetSchema.optional(),
  workspaceId: automationWorkspaceIdSchema.nullable().optional(),
}).strict().refine(
  (input) => Object.keys(input).length > 0,
  "At least one behavior-changing field is required",
)

export const runAutomationNowSchema = z.object({
  executionTarget: automationExecutionTargetSchema.optional(),
})

export const automationListSchema = z.object({
  items: z.array(z.object({
    automation: automationSchema,
    revision: automationRevisionSchema,
    latestRun: automationRunSchema.nullable(),
  })),
  nextCursor: z.string().nullable(),
}).meta({ ref: "AutomationList" })

export const automationDetailSchema = z.object({
  automation: automationSchema,
  revision: automationRevisionSchema,
  latestRun: automationRunSchema.nullable(),
}).meta({ ref: "AutomationDetail" })

export const automationRunReceiptSchema = z.object({
  run: automationRunSchema,
  automation: automationSchema,
  revision: automationRevisionSchema,
  events: z.array(automationRunEventSchema),
}).meta({ ref: "AutomationRunReceipt" })

export const REMOTE_SESSION_TRANSCRIPT_TEXT_MAX_LENGTH = 20_000
export const REMOTE_SESSION_TOOL_SUMMARY_MAX_LENGTH = 2_000
export const REMOTE_SESSION_TRANSCRIPT_PARTS_MAX = 200
export const REMOTE_SESSION_REASONING_PART_MAX_LENGTH = 4_000

const boundedSummarySchema = z.string().max(REMOTE_SESSION_TOOL_SUMMARY_MAX_LENGTH).nullable()

export const remoteSessionTranscriptPartSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string().max(REMOTE_SESSION_TRANSCRIPT_TEXT_MAX_LENGTH) }),
  z.object({
    type: z.literal("reasoning"),
    text: z.string().max(REMOTE_SESSION_REASONING_PART_MAX_LENGTH),
    durationMs: timestampSchema.optional(),
  }),
  z.object({
    type: z.literal("tool"),
    id: z.string().max(240),
    name: z.string().max(240),
    status: z.string().max(60).nullable(),
    title: z.string().max(240).optional(),
    input: boundedSummarySchema,
    output: boundedSummarySchema,
    error: boundedSummarySchema,
    truncated: z.boolean(),
    startedAt: timestampSchema.optional(),
    endedAt: timestampSchema.optional(),
  }),
])
const remoteSessionCommandErrorSchema = z.object({
  code: z.string().trim().min(1).max(60),
  message: z.string().trim().min(1).max(2000),
})
export const remoteSessionStatusSchema = z.enum(["running", "waiting", "idle", "error"])
export const remoteSessionWaitingForSchema = z.enum(["permission", "question"])
export const remoteSessionEngineSchema = z.enum(["v1", "v2"])
/**
 * What a remote session waits on the person for, as plain text from the
 * other computer. Never render it as live links or run anything from it.
 */
export const REMOTE_SESSION_PENDING_QUESTIONS_MAX = 10
export const REMOTE_SESSION_PENDING_OPTIONS_MAX = 50
export const remoteSessionPendingQuestionSchema = z.object({
  header: z.string().max(240),
  question: z.string().max(2000),
  options: z.array(z.object({ label: z.string().min(1).max(240), description: z.string().max(1000) })).max(REMOTE_SESSION_PENDING_OPTIONS_MAX),
  multiple: z.boolean(),
  custom: z.boolean(),
})
export const remoteSessionPendingSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("question"),
    requestId: z.string().trim().min(1).max(240),
    questions: z.array(remoteSessionPendingQuestionSchema).min(1).max(REMOTE_SESSION_PENDING_QUESTIONS_MAX),
  }),
  z.object({
    kind: z.literal("permission"),
    requestId: z.string().trim().min(1).max(240),
    title: z.string().min(1).max(240),
    detail: z.string().max(2000),
    command: z.string().min(1).max(2000).optional(),
  }),
])
export type RemoteSessionPending = z.infer<typeof remoteSessionPendingSchema>
/** Open questions and permissions a read lists at once; the rest follow as these are answered. */
export const REMOTE_SESSION_PENDING_ITEMS_MAX = 5
/**
 * The person's answer. A remote surface never approves "always". `dismiss`
 * closes a question without answering it, as the Dismiss button on the
 * computer does; it needs a runner with remote_session_access_v1.
 */
export const remoteSessionAnswerInputSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("question"),
    requestId: z.string().trim().min(1).max(240),
    answers: z.array(z.array(z.string().trim().min(1).max(2000)).max(REMOTE_SESSION_PENDING_OPTIONS_MAX)).min(1).max(REMOTE_SESSION_PENDING_QUESTIONS_MAX),
  }),
  z.object({
    kind: z.literal("permission"),
    requestId: z.string().trim().min(1).max(240),
    decision: z.enum(["once", "reject"]),
  }),
  z.object({
    kind: z.literal("dismiss"),
    requestId: z.string().trim().min(1).max(240),
  }),
])
export type RemoteSessionAnswerInput = z.infer<typeof remoteSessionAnswerInputSchema>
/** The status line's short form of a pending request: enough to show it and answer a single choice. */
export const remoteSessionPendingSummarySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("question"),
    requestId: z.string().max(240),
    question: z.string().max(2000),
    options: z.array(z.string().max(240)).max(REMOTE_SESSION_PENDING_OPTIONS_MAX),
    multiple: z.boolean(),
    custom: z.boolean(),
    questionCount: z.number().int().min(1).max(REMOTE_SESSION_PENDING_QUESTIONS_MAX),
  }),
  z.object({
    kind: z.literal("permission"),
    requestId: z.string().max(240),
    title: z.string().max(240),
  }),
])
export const REMOTE_SESSION_LATEST_STEP_MAX_LENGTH = 240
export const REMOTE_SESSION_STATUS_THREADS_MAX = 10
export const REMOTE_SESSION_STATUS_WAIT_MAX_MS = 20_000
export const REMOTE_SESSION_STATUS_PREVIEW_MAX_LENGTH = 280
export const remoteSessionStatusThreadInputSchema = z.object({
  commandId: idSchema.optional(),
  sessionId: z.string().trim().min(1).max(240).optional(),
  version: z.string().trim().min(1).max(64).optional(),
}).refine((thread) => (thread.commandId === undefined) !== (thread.sessionId === undefined), {
  message: "Pass exactly one of commandId or sessionId.",
})
export const remoteSessionStatusRequestSchema = z.object({
  threads: z.array(remoteSessionStatusThreadInputSchema).min(1).max(REMOTE_SESSION_STATUS_THREADS_MAX),
  waitMs: z.number().int().min(0).max(REMOTE_SESSION_STATUS_WAIT_MAX_MS).optional(),
  includePendingDetail: z.boolean().optional(),
})
export type RemoteSessionStatusRequest = z.infer<typeof remoteSessionStatusRequestSchema>
/** starting: not yet picked up by its computer. idle: finished its turn. */
export const remoteSessionThreadStateSchema = z.enum(["starting", "running", "waiting", "idle", "error"])
export type RemoteSessionThreadState = z.infer<typeof remoteSessionThreadStateSchema>
export const remoteSessionThreadStatusSchema = z.object({
  ref: z.string().max(240),
  changed: z.literal(true),
  version: z.string().max(64),
  target: z.enum(["cloud", "desktop"]),
  state: remoteSessionThreadStateSchema,
  waitingFor: remoteSessionWaitingForSchema.nullable(),
  title: z.string().max(240).nullable(),
  computerId: z.string().max(160).nullable(),
  computerLabel: z.string().max(240).nullable(),
  sessionId: z.string().max(240).nullable(),
  workspaceId: z.string().max(240).nullable(),
  messageCount: z.number().int().min(0).nullable(),
  preview: z.string().max(REMOTE_SESSION_STATUS_PREVIEW_MAX_LENGTH).nullable(),
  latestStep: z.string().max(REMOTE_SESSION_LATEST_STEP_MAX_LENGTH).nullable().optional(),
  error: remoteSessionCommandErrorSchema.nullable(),
  observedAt: timestampSchema.nullable(),
  pending: remoteSessionPendingSummarySchema.nullable().optional(),
  pendingDetail: remoteSessionPendingSchema.nullable().optional(),
})
export type RemoteSessionThreadStatus = z.infer<typeof remoteSessionThreadStatusSchema>
export const remoteSessionThreadUnchangedSchema = z.object({
  ref: z.string().max(240),
  changed: z.literal(false),
  version: z.string().max(64),
  stale: z.boolean().optional(),
})
export const remoteSessionStatusResultSchema = z.object({
  threads: z.array(z.discriminatedUnion("changed", [remoteSessionThreadStatusSchema, remoteSessionThreadUnchangedSchema])),
  retryAfterMs: z.number().int().min(0).nullable(),
})
export const REMOTE_SESSION_TRANSCRIPT_PAGE_MAX = 100
export const remoteSessionTranscriptToolCallSchema = z.object({
  id: z.string().max(240),
  name: z.string().max(240),
  status: z.string().max(60).nullable(),
  input: boundedSummarySchema,
  output: boundedSummarySchema,
  error: boundedSummarySchema,
  truncated: z.boolean(),
})
export type RemoteSessionTranscriptPart = z.infer<typeof remoteSessionTranscriptPartSchema>
export const remoteSessionTranscriptMessageSchema = z.object({
  id: z.string().max(240),
  role: z.enum(["user", "assistant"]),
  createdAt: timestampSchema.nullable(),
  text: z.string().max(REMOTE_SESSION_TRANSCRIPT_TEXT_MAX_LENGTH),
  truncated: z.boolean(),
  toolCalls: z.array(remoteSessionTranscriptToolCallSchema).max(200),
  error: remoteSessionCommandErrorSchema.nullable(),
  parts: z.array(remoteSessionTranscriptPartSchema).max(REMOTE_SESSION_TRANSCRIPT_PARTS_MAX).optional(),
  completedAt: timestampSchema.nullable().optional(),
})
export type RemoteSessionTranscriptMessage = z.infer<typeof remoteSessionTranscriptMessageSchema>
export const remoteSessionReadResultSchema = z.object({
  historyScope: z.enum(["full", "context"]).optional(),
  title: z.string().max(240).nullable(),
  status: remoteSessionStatusSchema,
  waitingFor: remoteSessionWaitingForSchema.nullable(),
  lastError: remoteSessionCommandErrorSchema.nullable(),
  messageCount: z.number().int().min(0),
  from: z.enum(["start", "end"]),
  messages: z.array(remoteSessionTranscriptMessageSchema).max(REMOTE_SESSION_TRANSCRIPT_PAGE_MAX),
  nextCursor: z.string().max(160).nullable(),
  pending: remoteSessionPendingSchema.nullable().optional(),
  pendingItems: z.array(remoteSessionPendingSchema).max(REMOTE_SESSION_PENDING_ITEMS_MAX).optional(),
})
export type RemoteSessionReadResult = z.infer<typeof remoteSessionReadResultSchema>
