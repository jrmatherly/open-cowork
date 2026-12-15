// Copied from different-ai/openwork packages/types/src/automations.ts @ v0.18.79 (verbatim function bodies).
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Only the schemas of the automation answers the server sends, the create, update and run-now bodies, and the transcript parts the agent chat reuses, are copied. No local stubs.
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

export const createCloudAutomationSchema = z.object({
  name: z.string().trim().min(1).max(120),
  schedule: automationScheduleSchema,
  action: automationActionSchema,
}).strict().transform((value) => ({ ...value, executionTarget: "cloud" as const }))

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
  maximumRuntimeMs: automationRevisionSchema.shape.maximumRuntimeMs.optional().describe("Maximum Cloud agent run time in milliseconds, from 10 seconds to 60 minutes. Requires automationHourRuntime. Omitting it preserves the saved limit."),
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
