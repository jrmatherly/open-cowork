// Copied from different-ai/openwork packages/types/src/automations.ts @ v0.18.79 (verbatim function bodies).
// Re-copied at v0.18.81: updateAutomationSchema. At v0.18.82: createCloudAutomationSchema, and at the end the desktop runner schemas and legacyCreateAutomationSchema.
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Only the schemas of the automation answers the server sends, the create, update and run-now bodies, the transcript parts the agent chat reuses, the remote-session status, read, pending and answer schemas, what a desktop runner sends and reads, and a desktop's presence, are copied. No local stubs.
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

export const AUTOMATION_MODEL_ATTENTION_CAPABILITY = "model_attention_v1" as const
export const REMOTE_SESSION_DESKTOP_RUNNER_CAPABILITY = "remote_session_v1"
/**
 * The runner can answer read, send, and stop requests for the remote sessions
 * it delivered. Released runners registered only remote_session_v1 and would
 * misread the request work item, so Den routes requests by this capability.
 */
export const REMOTE_SESSION_CONTROL_RUNNER_CAPABILITY = "remote_session_control_v1"
/** An interactive session runner, never a scheduled Automation executor. */
export const REMOTE_SESSION_ONLY_RUNNER_CAPABILITY = "remote_session_only_v1"
/** Sticky, same-owner recovery backed by a local effects journal. */
export const REMOTE_SESSION_RECOVERY_RUNNER_CAPABILITY = "remote_session_recovery_v1"
/**
 * The runner reports the question or permission a session waits on and takes
 * the person's answer to it. Den sends answer requests only to these runners.
 */
export const REMOTE_SESSION_ANSWER_RUNNER_CAPABILITY = "remote_session_answer_v1"
/**
 * The runner honours its owner's session access choice: it can attach a remote
 * caller to a session that was started on the computer itself, reports the
 * sessions it has while the owner allows all of them, lists every open
 * question and permission of a session, and can dismiss a question. Den sends
 * attach commands and dismissals only to these runners.
 */
export const REMOTE_SESSION_ACCESS_RUNNER_CAPABILITY = "remote_session_access_v1"
/**
 * The runner's owner can turn remote access off or leave it unchosen, the
 * runner enforces `off` itself, and its session report says whether the owner
 * chose (`chosen`). Runners released before this choice existed report
 * `created` on their own and cannot be allowed or turned off by their owner,
 * so under an organization's opt-in only runners with this capability can be
 * allowed.
 */
export const REMOTE_SESSION_CHOICE_RUNNER_CAPABILITY = "remote_session_choice_v1"
/** The runner can claim shell commands scoped to its shared sandbox folders. */
export const COMPUTER_SHELL_RUNNER_CAPABILITY = "computer_shell_v1"
export const AUTOMATION_MODEL_ATTENTION_CAPABILITY_HEADER = "x-openwork-automation-model-attention" as const
export const automationDesktopRunnerCapabilitySchema = z.enum([
  AUTOMATION_MODEL_ATTENTION_CAPABILITY,
  REMOTE_SESSION_DESKTOP_RUNNER_CAPABILITY,
  REMOTE_SESSION_CONTROL_RUNNER_CAPABILITY,
  REMOTE_SESSION_ONLY_RUNNER_CAPABILITY,
  REMOTE_SESSION_RECOVERY_RUNNER_CAPABILITY,
  REMOTE_SESSION_ANSWER_RUNNER_CAPABILITY,
  REMOTE_SESSION_ACCESS_RUNNER_CAPABILITY,
  REMOTE_SESSION_CHOICE_RUNNER_CAPABILITY,
  COMPUTER_SHELL_RUNNER_CAPABILITY,
])
/**
 * Released Dens accept at most five capabilities and answer 400 to more, so a
 * runner that registers a longer list must step down to five when refused.
 */
export const AUTOMATION_DESKTOP_RUNNER_CAPABILITY_LIMIT = 8
export type AutomationDesktopRunnerCapability = z.infer<typeof automationDesktopRunnerCapabilitySchema>

export const automationDesktopRunnerRegistrationSchema = z.object({
  runnerId: idSchema.min(8),
  protocolVersion: z.literal(1),
  supportedExecutionTargets: z.array(z.literal("desktop")).length(1),
  capabilities: z.array(automationDesktopRunnerCapabilitySchema).max(AUTOMATION_DESKTOP_RUNNER_CAPABILITY_LIMIT).default([]),
  appVersion: z.string().trim().min(1).max(80),
  platform: z.enum(["darwin", "win32", "linux"]),
  concurrency: z.number().int().min(1).max(4),
})
export type AutomationDesktopRunnerRegistration = z.infer<typeof automationDesktopRunnerRegistrationSchema>

export const automationRunnerNotificationSchema = z.object({
  type: z.enum(["automation_work_available", "automation_cancellation_available", "remote_session_work_available"]),
  cursor: z.string().trim().min(1).max(40),
}).strict()
export type AutomationRunnerNotification = z.infer<typeof automationRunnerNotificationSchema>

export const automationRunnerWorkItemSchema = z.union([
  z.object({
    runId: idSchema,
    executionTarget: z.literal("desktop"),
    workspaceId: automationWorkspaceIdSchema.optional(),
  }),
  z.object({ kind: z.literal("remote_session_create"), commandId: idSchema }),
  z.object({ kind: z.literal("remote_session_request"), requestId: idSchema }),
  z.object({ kind: z.literal("remote_session_attach"), commandId: idSchema }),
])
/** Runs a desktop may claim per work poll; a runner skips the ones pinned elsewhere. */
export const AUTOMATION_RUNNER_WORK_RUN_LIMIT = 20
export const runnerEnginePolicySchema = z.object({ upgrade: z.boolean() })
/**
 * What other devices may do on a computer, through its owner's account.
 * `off`: nothing: no task can be started there and no session reached.
 * `created`: tasks can be started there, and only sessions started that way
 * can be reached (what released runners do). `all`: also sessions started on
 * the computer itself, once the caller attaches to one. The owner chooses per
 * computer and organization, the organization sets the most that may be
 * chosen; the narrower of the two applies, and the computer enforces it.
 */
export const remoteSessionAccessModeSchema = z.enum(["off", "created", "all"])
export type RemoteSessionAccessMode = z.infer<typeof remoteSessionAccessModeSchema>
export const DEFAULT_REMOTE_SESSION_ACCESS_MODE: RemoteSessionAccessMode = "created"
const REMOTE_SESSION_ACCESS_ORDER: Record<RemoteSessionAccessMode, number> = { off: 0, created: 1, all: 2 }
/** The narrower of the organization's ceiling and the owner's choice. */
export function effectiveRemoteSessionAccess(ceiling: RemoteSessionAccessMode, choice: RemoteSessionAccessMode): RemoteSessionAccessMode {
  return REMOTE_SESSION_ACCESS_ORDER[choice] <= REMOTE_SESSION_ACCESS_ORDER[ceiling] ? choice : ceiling
}
/**
 * What applies on a computer whose owner has not chosen. With the
 * organization's opt-in (feature `remoteTasksOptIn`) that is `off`: nothing
 * reaches a computer until its owner allows it. Without it, `created`, as
 * before the choice existed.
 */
export function unchosenRemoteSessionAccess(optIn: boolean | undefined): RemoteSessionAccessMode {
  return optIn === true ? "off" : DEFAULT_REMOTE_SESSION_ACCESS_MODE
}
/**
 * What Den tells a runner about session access. Absent when the organization
 * uses none of it, which means a ceiling of `created` and no opt-in.
 */
export const runnerSessionAccessPolicySchema = z.object({
  ceiling: remoteSessionAccessModeSchema,
  optIn: z.boolean().optional(),
})
export const automationRunnerWorkResponseSchema = z.object({
  items: z.array(automationRunnerWorkItemSchema).max(AUTOMATION_RUNNER_WORK_RUN_LIMIT + 15),
  enginePolicy: runnerEnginePolicySchema.optional(),
  sessionAccess: runnerSessionAccessPolicySchema.optional(),
})
export type AutomationRunnerWorkResponse = z.infer<typeof automationRunnerWorkResponseSchema>

/** Workspaces and models a desktop reports per workspace; anything beyond is dropped. */
export const DESKTOP_INVENTORY_WORKSPACE_LIMIT = 50
export const DESKTOP_INVENTORY_MODEL_LIMIT = 200
const desktopInventoryIdSchema = z.string().trim().min(1).max(240)

export const desktopInventoryModelSchema = z.object({
  providerId: z.string().trim().min(1).max(160),
  modelId: z.string().trim().min(1).max(160),
  name: z.string().trim().min(1).max(200),
})
export type DesktopInventoryModel = z.infer<typeof desktopInventoryModelSchema>

export const desktopInventoryWorkspaceSchema = z.object({
  workspaceId: desktopInventoryIdSchema,
  name: z.string().trim().min(1).max(120),
  active: z.boolean(),
  engine: z.enum(["v1", "v2"]),
  defaultModel: z.object({
    providerId: z.string().trim().min(1).max(160),
    modelId: z.string().trim().min(1).max(160),
    variant: z.string().trim().min(1).max(60).optional(),
  }).nullable(),
  models: z.array(desktopInventoryModelSchema).max(DESKTOP_INVENTORY_MODEL_LIMIT),
})
export type DesktopInventoryWorkspace = z.infer<typeof desktopInventoryWorkspaceSchema>

/**
 * What a desktop runner has, reported to `PUT /v1/automation-runner/inventory`
 * when it connects and when it changes. Den keeps only the latest report per
 * runner. Objects are deliberately not strict so either side can add fields.
 */
export const desktopRunnerInventorySchema = z.object({
  computer: z.object({
    label: z.string().trim().min(1).max(120),
    platform: z.enum(["darwin", "win32", "linux"]),
    appVersion: z.string().trim().min(1).max(80),
  }),
  workspaces: z.array(desktopInventoryWorkspaceSchema).max(DESKTOP_INVENTORY_WORKSPACE_LIMIT),
})
export type DesktopRunnerInventory = z.infer<typeof desktopRunnerInventorySchema>
export const desktopRunnerInventoryResponseSchema = z.object({
  ok: z.literal(true),
  updatedAt: timestampSchema,
  enginePolicy: runnerEnginePolicySchema.optional(),
})

/**
 * Sessions a runner reports to `PUT /v1/session-runners/sessions`. A runner
 * reports its sessions only while its effective access is `all`; with
 * `created` or `off` it reports an empty list once, which tells Den what
 * applies there and clears what Den kept. Den
 * keeps only the latest report per runner and shows it to the owner alone.
 */
export const RUNNER_SESSION_REPORT_LIMIT = 100
/** Largest epoch millisecond timestamp expressible with an RFC 3339 four-digit year. */
export const RUNNER_SESSION_TIMESTAMP_MAX = 253_402_300_799_999
export const runnerReportedSessionSchema = z.object({
  workspaceId: desktopInventoryIdSchema,
  sessionId: desktopInventoryIdSchema,
  title: z.string().max(240),
  engine: z.enum(["v1", "v2"]),
  updatedAt: timestampSchema.max(RUNNER_SESSION_TIMESTAMP_MAX),
  working: z.boolean().optional(),
})
export type RunnerReportedSession = z.infer<typeof runnerReportedSessionSchema>
export const runnerSessionReportSchema = z.object({
  access: remoteSessionAccessModeSchema,
  chosen: z.boolean().optional(),
  sessions: z.array(runnerReportedSessionSchema).max(RUNNER_SESSION_REPORT_LIMIT),
}).refine((report) => report.access === "all" || report.sessions.length === 0, {
  message: "Sessions are reported only while access is all.",
})
export type RunnerSessionReport = z.infer<typeof runnerSessionReportSchema>
export const runnerSessionReportResponseSchema = z.object({
  ok: z.literal(true),
  updatedAt: timestampSchema,
  sessionAccess: runnerSessionAccessPolicySchema,
})

export const remoteSessionCommandAssignmentSchema = z.object({
  commandId: idSchema,
  kind: z.literal("remote_session_create"),
  title: z.string().trim().min(1).max(120),
  prompt: z.string().min(1).max(100_000).nullable(),
  model: z.object({
    providerId: idSchema,
    modelId: idSchema,
    variant: z.string().trim().min(1).max(60).nullable(),
  }).nullable(),
  expiresAt: timestampSchema,
  workspaceId: desktopInventoryIdSchema.nullable().optional(),
})
/**
 * Attach a remote caller to a session that already exists on the computer.
 * The computer refuses with `session_access_denied` unless its owner allows
 * all sessions, and with `session_unavailable` when the session is not in that
 * workspace. Delivered, the command behaves like a create's: its session can
 * be read, sent to, stopped and answered. `prompt` and `model` are always null
 * and present only so both assignment kinds share one shape.
 */
export const remoteSessionAttachAssignmentSchema = z.object({
  commandId: idSchema,
  kind: z.literal("remote_session_attach"),
  title: z.string().trim().min(1).max(120),
  prompt: z.null(),
  model: z.null(),
  expiresAt: timestampSchema,
  workspaceId: desktopInventoryIdSchema,
  sessionId: desktopInventoryIdSchema,
})
export type RemoteSessionAttachAssignment = z.infer<typeof remoteSessionAttachAssignmentSchema>
export const remoteSessionCommandClaimResponseSchema = z.object({
  assignment: z.discriminatedUnion("kind", [remoteSessionCommandAssignmentSchema, remoteSessionAttachAssignmentSchema]),
})
const remoteSessionCommandResultSummarySchema = z.string().max(4096).optional()

export const remoteSessionCommandCompleteRequestSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("delivered"),
    sessionId: z.string().trim().min(1).max(240),
    workspaceId: z.string().trim().min(1).max(240),
    resultSummary: remoteSessionCommandResultSummarySchema,
    error: z.never().optional(),
  }),
  z.object({
    status: z.literal("failed"),
    sessionId: z.never().optional(),
    workspaceId: z.never().optional(),
    resultSummary: remoteSessionCommandResultSummarySchema,
    error: remoteSessionCommandErrorSchema,
  }),
])
export type RemoteSessionCommandCompleteRequest = z.infer<typeof remoteSessionCommandCompleteRequestSchema>
export const remoteSessionCommandCompleteResponseSchema = z.object({
  command: z.object({
    id: idSchema,
    status: z.enum(["delivered", "failed"]),
    sessionId: z.string().max(240).nullable(),
    workspaceId: z.string().max(240).nullable(),
  }),
})

export const REMOTE_SESSION_FINAL_TEXT_MAX_LENGTH = 20_000

export const remoteSessionModelSchema = z.object({
  providerId: idSchema,
  modelId: idSchema,
  variant: z.string().trim().min(1).max(60).nullable().optional(),
})

export const remoteSessionCommandSessionReportSchema = z.object({
  status: remoteSessionStatusSchema,
  waitingFor: remoteSessionWaitingForSchema.nullable().optional(),
  engine: remoteSessionEngineSchema.optional(),
  model: remoteSessionModelSchema.nullable().optional(),
  finalText: z.string().max(REMOTE_SESSION_FINAL_TEXT_MAX_LENGTH).optional(),
  error: remoteSessionCommandErrorSchema.nullable().optional(),
  messageCount: z.number().int().min(0).optional(),
  latestStep: z.string().max(REMOTE_SESSION_LATEST_STEP_MAX_LENGTH).nullable().optional(),
  pending: remoteSessionPendingSchema.nullable().optional(),
  tail: z.lazy(() => remoteSessionReadResultSchema).nullable().optional(),
  observedAt: timestampSchema,
})
export type RemoteSessionCommandSessionReport = z.infer<typeof remoteSessionCommandSessionReportSchema>
export const remoteSessionCommandSessionReportResponseSchema = z.object({ ok: z.literal(true) })

export const REMOTE_SESSION_REQUEST_RESULT_MAX_BYTES = 256 * 1024

export const remoteSessionRequestActionSchema = z.enum(["read", "send", "stop", "answer"])
export type RemoteSessionRequestAction = z.infer<typeof remoteSessionRequestActionSchema>
const remoteSessionMessageIdSchema = z.string().regex(/^msg_[a-zA-Z0-9]+$/).max(160)
export const remoteSessionReadInputSchema = z.object({
  from: z.enum(["start", "end"]),
  cursor: z.string().trim().min(1).max(160).nullable(),
  limit: z.number().int().min(1).max(REMOTE_SESSION_TRANSCRIPT_PAGE_MAX),
})
export const remoteSessionSendInputSchema = z.object({
  prompt: z.string().min(1).max(100_000),
  messageId: remoteSessionMessageIdSchema.nullable(),
  model: remoteSessionModelSchema.nullable(),
})
export const remoteSessionStopInputSchema = z.object({
  messageId: z.string().trim().min(1).max(160).nullable(),
})
export const remoteSessionRequestInputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("read"), input: remoteSessionReadInputSchema }),
  z.object({ action: z.literal("send"), input: remoteSessionSendInputSchema }),
  z.object({ action: z.literal("stop"), input: remoteSessionStopInputSchema }),
  z.object({ action: z.literal("answer"), input: remoteSessionAnswerInputSchema }),
])
export type RemoteSessionRequestInput = z.infer<typeof remoteSessionRequestInputSchema>
const remoteSessionRequestAssignmentBase = {
  requestId: idSchema,
  kind: z.literal("remote_session_request"),
  commandId: idSchema,
  sessionId: z.string().trim().min(1).max(240),
  workspaceId: z.string().trim().min(1).max(240),
  engine: remoteSessionEngineSchema.nullable(),
  expiresAt: timestampSchema,
}
export const remoteSessionRequestAssignmentSchema = z.discriminatedUnion("action", [
  z.object({ ...remoteSessionRequestAssignmentBase, action: z.literal("read"), input: remoteSessionReadInputSchema }),
  z.object({ ...remoteSessionRequestAssignmentBase, action: z.literal("send"), input: remoteSessionSendInputSchema }),
  z.object({ ...remoteSessionRequestAssignmentBase, action: z.literal("stop"), input: remoteSessionStopInputSchema }),
  z.object({ ...remoteSessionRequestAssignmentBase, action: z.literal("answer"), input: remoteSessionAnswerInputSchema }),
])
export type RemoteSessionRequestAssignment = z.infer<typeof remoteSessionRequestAssignmentSchema>
export const remoteSessionRequestClaimResponseSchema = z.object({
  assignment: remoteSessionRequestAssignmentSchema,
})

export const remoteSessionSendResultSchema = z.object({
  messageId: z.string().max(160).nullable(),
  alreadyPresent: z.boolean(),
})
export const remoteSessionStopResultSchema = z.object({
  stopped: z.boolean(),
  reason: z.enum(["different_turn"]).nullable(),
})
export const remoteSessionAnswerResultSchema = z.object({
  requestId: z.string().max(240),
  alreadyAnswered: z.boolean(),
})
export const remoteSessionRequestResultSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("read"), result: remoteSessionReadResultSchema }),
  z.object({ action: z.literal("send"), result: remoteSessionSendResultSchema }),
  z.object({ action: z.literal("stop"), result: remoteSessionStopResultSchema }),
  z.object({ action: z.literal("answer"), result: remoteSessionAnswerResultSchema }),
])
export type RemoteSessionRequestResult = z.infer<typeof remoteSessionRequestResultSchema>
export const remoteSessionRequestCompleteRequestSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("done"),
    outcome: remoteSessionRequestResultSchema,
    error: z.never().optional(),
  }),
  z.object({
    status: z.literal("failed"),
    outcome: z.never().optional(),
    error: remoteSessionCommandErrorSchema,
  }),
]).refine(
  (body) => body.status !== "done"
    || new TextEncoder().encode(JSON.stringify(body.outcome)).byteLength <= REMOTE_SESSION_REQUEST_RESULT_MAX_BYTES,
  { message: `The result must be at most ${REMOTE_SESSION_REQUEST_RESULT_MAX_BYTES} bytes`, path: ["outcome"] },
)
export type RemoteSessionRequestCompleteRequest = z.infer<typeof remoteSessionRequestCompleteRequestSchema>
export const remoteSessionRequestCompleteResponseSchema = z.object({
  request: z.object({ id: idSchema, status: z.enum(["done", "failed"]) }),
})
export const remoteSessionRequestPendingResponseSchema = z.object({
  items: z.array(z.object({ kind: z.literal("remote_session_request"), requestId: idSchema })).max(5),
})

export const automationRunnerTokenResponseSchema = z.object({
  token: z.string().trim().min(32).max(512),
  expiresAt: timestampSchema,
  eventsPath: z.literal("/v1/automation-runners/events"),
}).meta({ ref: "AutomationRunnerTokenResponse" })
export type AutomationRunnerTokenResponse = z.infer<typeof automationRunnerTokenResponseSchema>

/** Whether a Desktop Automation has anywhere to run right now. */
export const automationDesktopRunnerPresenceSchema = z.object({
  connected: z.boolean(),
  lastSeenAt: timestampSchema.nullable(),
}).meta({ ref: "AutomationDesktopRunnerPresence" })
export type AutomationDesktopRunnerPresence = z.infer<typeof automationDesktopRunnerPresenceSchema>

export const automationDesktopRunnerAssignmentSchema = z.object({
  executionTarget: z.literal("desktop"),
  runId: idSchema,
  automationId: idSchema,
  automationName: z.string().trim().min(1).max(120),
  instructions: z.string().trim().min(1).max(100_000),
  model: automationModelSchema,
  timeoutMs: z.number().int().min(10_000).max(60 * 60 * 1_000),
  leaseExpiresAt: timestampSchema,
  attempt: z.number().int().positive(),
  workspaceId: automationWorkspaceIdSchema.nullable().optional(),
})
export type AutomationDesktopRunnerAssignment = z.infer<typeof automationDesktopRunnerAssignmentSchema>

export const automationDesktopRunnerResultSchema = z.object({
  attempt: z.number().int().positive(),
  status: z.enum(["succeeded", "failed", "cancelled"]),
  sessionId: z.string().trim().min(1).max(240).nullable(),
  workspaceId: z.string().trim().min(1).max(240).nullable(),
  resultSummary: z.string().max(20_000).nullable(),
  usage: automationUsageSchema,
  error: automationErrorSchema.nullable(),
})
export type AutomationDesktopRunnerResult = z.infer<typeof automationDesktopRunnerResultSchema>

export const automationRunnerHeartbeatRequestSchema = z.object({ attempt: z.number().int().positive() })
export const automationRunnerHeartbeatResponseSchema = z.object({
  attempt: z.number().int().positive(),
  leaseValid: z.literal(true),
  cancelRequested: z.boolean(),
  leaseExpiresAt: timestampSchema,
})
export const automationRunnerEventRequestSchema = z.object({
  attempt: z.number().int().positive(),
  sequence: z.number().int().positive(),
  type: z.enum(["user", "assistant", "capability_search", "capability_execution", "usage", "warning", "terminal"]),
  payload: z.record(z.string(), z.unknown()),
  createdAt: timestampSchema,
})

const legacyCreateAutomationSchema = z.object({
  name: z.string().trim().min(1).max(120),
  instructions: z.string().trim().min(1).max(100_000),
  schedule: automationScheduleSchema,
  model: automationModelSchema,
  workspaceId: automationWorkspaceIdSchema.nullable().optional(),
})

// new code: the export the server's create route uses; the client keeps this one private.
export { legacyCreateAutomationSchema }
