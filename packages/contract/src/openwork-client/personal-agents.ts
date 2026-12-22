// Copied from different-ai/openwork packages/types/src/den/personal-agents.ts @ v0.18.79 (verbatim function bodies).
// Copied at v0.18.82: personalAgentShareListSchema, setPersonalAgentShareSchema, personalAgentPendingChangeSchema.
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Only the schemas of the agent answers the server sends, and the bodies it reads, are copied. Local stubs:
// - the import from @openwork/types/automations reads the same names from ./automations.js;
// - conversationReferencesSchema (from @openwork/types/conversation-references) is defined below.
import { z } from "zod"
import {
  automationDetailSchema,
  automationExecutionTargetSchema,
  automationModelSchema,
  automationRunSchema,
  automationRunStatusSchema,
  automationScheduleSchema,
  automationStateSchema,
  REMOTE_SESSION_TRANSCRIPT_PARTS_MAX,
  remoteSessionTranscriptPartSchema,
  scheduledAutomationSchema,
} from "./automations.js"

// new code: local stub; this server never sends references.
const conversationReferencesSchema = z.array(z.unknown()).max(8)

const idSchema = z.string().trim().min(1).max(160)
const timestampSchema = z.string().datetime({ offset: true })

export const PERSONAL_AGENT_NAME_MAX_LENGTH = 120
export const PERSONAL_AGENT_BRIEF_MAX_LENGTH = 20_000

export const PERSONAL_AGENT_ROUTINE_INSTRUCTIONS_MAX_LENGTH = 60_000
export const PERSONAL_AGENT_MEMORY_MAX_LENGTH = 20_000
export const PERSONAL_AGENT_MEMORY_NOTE_MAX_LENGTH = 2_000
export const PERSONAL_AGENT_ROUTINE_STATE_MAX_LENGTH = 4_000
export const PERSONAL_AGENT_TOOL_POLICY_MAX_CONNECTIONS = 100
export const PERSONAL_AGENT_TOOL_POLICY_MAX_TOOLS = 200
export const PERSONAL_AGENT_TOOL_POLICY_MAX_BLOCKED = 200

export const PERSONAL_AGENT_TOOL_POLICY_MAX_SCOPE_CHARACTERS = 32_000

export const personalAgentAccessSchema = z.enum(["allow", "ask", "block"]).meta({ ref: "PersonalAgentAccess" })

const connectionIdSchema = z.string().trim().min(1).max(160)
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const toolNameSchema = z.string().min(1).max(128).refine((name) => !LONE_SURROGATE.test(name), "Expected well-formed text")

export const personalAgentToolPolicySchema = z.object({
  connections: z.record(connectionIdSchema, personalAgentAccessSchema).default({}),
  tools: z.record(connectionIdSchema, z.record(toolNameSchema, personalAgentAccessSchema)).default({}),
}).strict().superRefine((policy, context) => {
  if (Object.keys(policy.connections).length > PERSONAL_AGENT_TOOL_POLICY_MAX_CONNECTIONS
    || Object.keys(policy.tools).length > PERSONAL_AGENT_TOOL_POLICY_MAX_CONNECTIONS) {
    context.addIssue({ code: "custom", message: `A tool policy may name at most ${PERSONAL_AGENT_TOOL_POLICY_MAX_CONNECTIONS} connections.` })
  }
  let blocked = Object.values(policy.connections).filter((access) => access === "block").length
  for (const [connectionId, tools] of Object.entries(policy.tools)) {
    if (Object.keys(tools).length > PERSONAL_AGENT_TOOL_POLICY_MAX_TOOLS) {
      context.addIssue({ code: "custom", path: ["tools", connectionId], message: `A tool policy may name at most ${PERSONAL_AGENT_TOOL_POLICY_MAX_TOOLS} tools of one connection.` })
    }
    blocked += Object.values(tools).filter((access) => access === "block").length
  }
  if (blocked > PERSONAL_AGENT_TOOL_POLICY_MAX_BLOCKED) {
    context.addIssue({ code: "custom", message: `A tool policy may block at most ${PERSONAL_AGENT_TOOL_POLICY_MAX_BLOCKED} connections and tools. Block the whole connection instead.` })
  }
}).meta({ ref: "PersonalAgentToolPolicy" })

export const personalAgentBriefSchema = z.string().trim().min(1).max(PERSONAL_AGENT_BRIEF_MAX_LENGTH)
  .describe("The agent's definition, as Markdown: who it is, what it does, how it reports. Every run of the agent starts from it.")

export const personalAgentMonthlyBudgetSchema = z.number().int().nonnegative().max(1_000_000_000_000)
  .describe("Monthly spending limit in millionths of a US dollar. Recorded now; not enforced yet.")

export const personalAgentStateSchema = z.enum(["active", "archived"]).meta({ ref: "PersonalAgentState" })

export const personalAgentRoleSchema = z.enum(["owner", "manager", "collaborator"]).meta({ ref: "PersonalAgentRole" })

export const personalAgentShareRoleSchema = z.enum(["manager", "collaborator"]).meta({ ref: "PersonalAgentShareRole" })

export const personalAgentPersonSchema = z.object({
  memberId: idSchema,
  name: z.string().max(240),
}).meta({ ref: "PersonalAgentPerson" })

export const personalAgentShareSchema = personalAgentPersonSchema.extend({
  role: personalAgentShareRoleSchema,
  createdAt: timestampSchema,
}).meta({ ref: "PersonalAgentShare" })

export const personalAgentShareListSchema = z.object({
  owner: personalAgentPersonSchema,
  items: z.array(personalAgentShareSchema),
}).meta({ ref: "PersonalAgentShareList" })

export const setPersonalAgentShareSchema = z.object({
  role: personalAgentShareRoleSchema,
}).strict().meta({ ref: "SetPersonalAgentShare" })

export const personalAgentSchema = z.object({
  id: idSchema,
  organizationId: idSchema,
  ownerMemberId: idSchema,
  memberId: idSchema.nullable().default(null),
  name: z.string().trim().min(1).max(PERSONAL_AGENT_NAME_MAX_LENGTH),
  state: personalAgentStateSchema,
  currentRevisionId: idSchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  archivedAt: timestampSchema.nullable(),
  pausedAt: timestampSchema.nullable().default(null)
    .describe("Set while an organization admin has paused the agent: nothing of it runs until it is resumed."),
}).meta({ ref: "PersonalAgent" })

export const personalAgentRevisionSchema = z.object({
  id: idSchema,
  agentId: idSchema,
  version: z.number().int().positive(),
  brief: personalAgentBriefSchema,
  toolPolicy: personalAgentToolPolicySchema,
  defaultExecutionTarget: automationExecutionTargetSchema,
  monthlyBudgetMicros: personalAgentMonthlyBudgetSchema.nullable(),
  digest: z.string().trim().min(16).max(128),
  createdAt: timestampSchema,
}).meta({ ref: "PersonalAgentRevision" })

export const personalAgentAudienceSchema = z.object({
  organization: z.boolean(),
  autoAddOrganization: z.boolean(),
  teams: z.array(z.object({ teamId: idSchema, name: z.string().max(240), autoAdd: z.boolean() })),
}).meta({ ref: "PersonalAgentAudience" })
export type PersonalAgentAudience = z.infer<typeof personalAgentAudienceSchema>

const NO_AUDIENCE: PersonalAgentAudience = { organization: false, autoAddOrganization: false, teams: [] }

export const personalAgentRoutineSummarySchema = z.object({
  id: idSchema,
  name: z.string().max(120),
  state: automationStateSchema,
  schedule: automationScheduleSchema,
  nextDueAt: timestampSchema.nullable(),
  latestRun: z.object({
    id: idSchema,
    status: automationRunStatusSchema,
    createdAt: timestampSchema,
    finishedAt: timestampSchema.nullable(),
  }).nullable(),
}).meta({ ref: "PersonalAgentRoutineSummary" })

export const personalAgentSpendSchema = z.object({
  monthMicros: z.number().int().nonnegative(),
  unpricedTokens: z.number().int().nonnegative(),
  budgetMicros: personalAgentMonthlyBudgetSchema.nullable()
    .describe("The limit that applies: the lowest of the owner's, the admin's for this agent and the organization's."),
  ownerBudgetMicros: personalAgentMonthlyBudgetSchema.nullable(),
  adminBudgetMicros: personalAgentMonthlyBudgetSchema.nullable(),
  overBudget: z.boolean(),
}).meta({ ref: "PersonalAgentSpend" })
export type PersonalAgentSpend = z.infer<typeof personalAgentSpendSchema>

const NO_SPEND: PersonalAgentSpend = { monthMicros: 0, unpricedTokens: 0, budgetMicros: null, ownerBudgetMicros: null, adminBudgetMicros: null, overBudget: false }

export const personalAgentDetailSchema = z.object({
  agent: personalAgentSchema,
  revision: personalAgentRevisionSchema,
  routineCount: z.number().int().nonnegative(),
  role: personalAgentRoleSchema.default("owner").describe("What the caller may do with this agent."),
  owner: personalAgentPersonSchema.nullable().default(null),
  sharedWith: z.array(personalAgentShareSchema).default([]),
  routines: z.array(personalAgentRoutineSummarySchema).default([]),
  spend: personalAgentSpendSchema.default(NO_SPEND),
  openRequestCount: z.number().int().nonnegative().default(0),
  audience: personalAgentAudienceSchema.default(NO_AUDIENCE),
  listed: z.boolean().default(true)
    .describe("False when the caller can use the agent through their organization or a team but has not opened it and it was not added for them: offer it, do not list it."),
  canShare: z.boolean().default(true)
    .describe("Whether the caller may share this agent now: their role allows it and the organization lets them."),
}).meta({ ref: "PersonalAgentDetail" })

export const personalAgentListSchema = z.object({
  items: z.array(personalAgentDetailSchema),
  nextCursor: z.string().nullable(),
}).meta({ ref: "PersonalAgentList" })

export const personalAgentNeverSchema = z.object({
  app: z.string().trim().min(1).max(80),
  action: z.string().trim().min(1).max(120).optional(),
}).strict().meta({ ref: "PersonalAgentNever" })

export const personalAgentAllowSchema = z.object({
  app: z.string().trim().min(1).max(255).describe("Exact name of an existing connector."),
  action: z.string().trim().min(1).max(120).describe("What the agent may do there without asking, such as \"create pages\"."),
}).strict().meta({ ref: "PersonalAgentAllow" })

const agentAllowSchema = z.array(personalAgentAllowSchema).max(20).optional()
  .describe("Actions the person said the agent may take without asking first. Only include what they asked for.")

const agentConnectorNamesSchema = z.array(z.string().trim().min(1).max(255)).max(50).optional()
  .describe("Exact names of existing connectors the agent needs for the requested job. Omit unrelated services.")

export const createPersonalAgentSchema = z.object({
  name: z.string().trim().min(1).max(PERSONAL_AGENT_NAME_MAX_LENGTH),
  brief: personalAgentBriefSchema,
  toolPolicy: personalAgentToolPolicySchema.optional(),
  never: z.array(personalAgentNeverSchema).max(20).optional(),
  allow: agentAllowSchema,
  connectorNames: agentConnectorNamesSchema,
  defaultExecutionTarget: automationExecutionTargetSchema.optional(),
  monthlyBudgetMicros: personalAgentMonthlyBudgetSchema.nullable().optional(),
  idempotencyKey: z.string().trim().min(8).max(128).optional()
    .describe("Sending the same key again returns the agent the first request made instead of making another."),
}).strict().meta({ ref: "CreatePersonalAgent" })

export const updatePersonalAgentSchema = z.object({
  name: z.string().trim().min(1).max(PERSONAL_AGENT_NAME_MAX_LENGTH).optional(),
  brief: personalAgentBriefSchema.optional(),
  toolPolicy: personalAgentToolPolicySchema.optional(),
  defaultExecutionTarget: automationExecutionTargetSchema.optional(),
  monthlyBudgetMicros: personalAgentMonthlyBudgetSchema.nullable().optional(),
}).strict().refine((input) => Object.keys(input).length > 0, "At least one field is required")
  .meta({ ref: "UpdatePersonalAgent" })

export const createPersonalAgentRoutineSchema = z.object({
  name: z.string().trim().min(1).max(120),
  instructions: z.string().trim().min(1).max(PERSONAL_AGENT_ROUTINE_INSTRUCTIONS_MAX_LENGTH)
    .describe("What this routine does each time it runs. The agent's brief is added in front of it."),
  schedule: automationScheduleSchema,
  model: automationModelSchema.optional()
    .describe("Omit to run on the organization's cloud default model."),
  executionTarget: z.literal("cloud").optional()
    .describe("A routine always runs in OpenWork Cloud; this may be omitted."),
}).strict().meta({ ref: "CreatePersonalAgentRoutine" })

export const runPersonalAgentNowSchema = z.object({
  routineId: idSchema.optional()
    .describe("Which of the agent's routines to run. Optional when the agent has exactly one."),
}).strict().meta({ ref: "RunPersonalAgentNow" })

export const personalAgentRunResponseSchema = z.object({
  run: automationRunSchema,
  routine: automationDetailSchema,
  agentRevision: personalAgentRevisionSchema.pick({ id: true, version: true }),
}).meta({ ref: "PersonalAgentRunResponse" })

export const updatePersonalAgentRoutineSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  instructions: z.string().trim().min(1).max(PERSONAL_AGENT_ROUTINE_INSTRUCTIONS_MAX_LENGTH).optional(),
  schedule: scheduledAutomationSchema.optional(),
  active: z.boolean().optional(),
}).strict().refine((input) => Object.keys(input).length > 0, "At least one field is required")
  .meta({ ref: "UpdatePersonalAgentRoutine" })

export const personalAgentRunListSchema = z.object({
  items: z.array(automationRunSchema),
}).meta({ ref: "PersonalAgentRunList" })

export const personalAgentChatSchema = z.object({
  agentId: idSchema,
  workspaceId: z.string().trim().min(1).max(240),
  sessionId: z.string().trim().min(1).max(240),
  updatedAt: timestampSchema,
}).meta({ ref: "PersonalAgentChat" })

export const personalAgentChatResponseSchema = z.object({
  chat: personalAgentChatSchema.nullable(),
}).meta({ ref: "PersonalAgentChatResponse" })

export const PERSONAL_AGENT_IMAGE_MAX_BYTES = 5 * 1024 * 1024
export const PERSONAL_AGENT_IMAGES_MAX = 4
export const personalAgentImageSchema = z.object({
  id: z.string().regex(/^fl_[a-f0-9]{32}$/),
  name: z.string().min(1).max(255),
  mediaType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
  size: z.number().int().positive().max(PERSONAL_AGENT_IMAGE_MAX_BYTES),
}).strict()

export const sendPersonalAgentChatMessageSchema = z.object({
  clientMessageId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).transform((value) => value.toLowerCase()),
  message: z.string().trim().max(16_000),
  attachments: z.array(personalAgentImageSchema).max(PERSONAL_AGENT_IMAGES_MAX).optional(),
  references: conversationReferencesSchema.optional(),
  handBack: z.boolean().optional()
    .describe("True when the person had control of the agent's browser or computer: the agent gets it back before this turn starts."),
}).strict().refine(input => input.message.length > 0 || Boolean(input.attachments?.length), "A message or image is required")

export const personalAgentChatPartSchema = z.discriminatedUnion("type", [
  remoteSessionTranscriptPartSchema.options[0],
  remoteSessionTranscriptPartSchema.options[1],
  remoteSessionTranscriptPartSchema.options[2].omit({ startedAt: true, endedAt: true }),
])

export const personalAgentArtifactSchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(255),
  mediaType: z.string().min(1).max(200),
  size: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative().optional(),
})

export const personalAgentDesktopViewSchema = z.enum(["browser", "computer"])

export const personalAgentDesktopPageSchema = z.object({
  id: z.string().min(1).max(32),
  url: z.string().min(1).max(2048),
  title: z.string().min(1).max(240),
})

export const personalAgentDesktopActivitySchema = z.object({
  views: z.array(personalAgentDesktopViewSchema).min(1).max(2),
  status: z.enum(["working", "completed", "failed"]),
  summary: z.string().max(240).optional(),
  pages: z.array(personalAgentDesktopPageSchema).max(12).optional(),
  reason: z.string().max(300).optional(),
})

export const personalAgentChatTurnSchema = z.object({
  id: z.string(),
  clientMessageId: z.string(),
  message: z.string(),
  attachments: z.array(personalAgentImageSchema).max(PERSONAL_AGENT_IMAGES_MAX).optional(),
  references: conversationReferencesSchema.optional(),
  status: z.enum(["running", "succeeded", "failed"]),
  reply: z.string().nullable(),
  parts: z.array(personalAgentChatPartSchema).max(REMOTE_SESSION_TRANSCRIPT_PARTS_MAX).optional(),
  outputs: z.array(personalAgentArtifactSchema).max(50).optional(),
  desktop: personalAgentDesktopActivitySchema.optional(),
  error: z.string().nullable(),
  createdAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().nullable(),
})

export const personalAgentStandingChatSchema = z.object({ turns: z.array(personalAgentChatTurnSchema) })

export const personalAgentChatTurnResponseSchema = z.object({ turn: personalAgentChatTurnSchema })

export const personalAgentChangeSchema = z.object({
  routineId: idSchema.optional(),
  schedule: scheduledAutomationSchema.optional(),
  instructions: z.string().trim().min(1).max(PERSONAL_AGENT_ROUTINE_INSTRUCTIONS_MAX_LENGTH).optional(),
  brief: personalAgentBriefSchema.optional(),
  name: z.string().trim().min(1).max(120).optional().describe("A new name for the routine."),
  active: z.boolean().optional().describe("Turn the routine on or off."),
  toolPolicy: personalAgentToolPolicySchema.optional().describe("The agent's tool settings after the change."),
  memoryNote: z.string().trim().min(1).max(PERSONAL_AGENT_MEMORY_NOTE_MAX_LENGTH).optional()
    .describe("Something for the agent to remember, added to its memory when the owner approves."),
  newRoutine: z.object({
    name: z.string().trim().min(1).max(120),
    instructions: z.string().trim().min(1).max(PERSONAL_AGENT_ROUTINE_INSTRUCTIONS_MAX_LENGTH),
    schedule: scheduledAutomationSchema,
  }).strict().optional().describe("A routine to add to the agent."),
}).strict().refine((change) => Boolean(change.schedule || change.instructions || change.brief || change.name || change.active !== undefined || change.newRoutine || change.toolPolicy || change.memoryNote), "Say what to change")
  .meta({ ref: "PersonalAgentChange" })

export const personalAgentRequestKindSchema = z.enum(["tool", "change"]).meta({ ref: "PersonalAgentRequestKind" })

export const personalAgentRequestStatusSchema = z.enum(["pending", "awaiting_owner", "denied", "allowed_once", "always_allowed", "approved", "used"])
  .meta({ ref: "PersonalAgentRequestStatus" })

export const personalAgentRequestSchema = z.object({
  id: idSchema,
  agentId: idSchema,
  kind: personalAgentRequestKindSchema,
  status: personalAgentRequestStatusSchema,
  requestedBy: personalAgentPersonSchema,
  requestedByCaller: z.boolean().default(false).describe("True when the caller is the person the request is for."),
  runId: idSchema.nullable(),
  connectionId: z.string().max(160).nullable(),
  connectionName: z.string().max(160).nullable(),
  toolName: z.string().max(128).nullable(),
  toolTitle: z.string().max(240).nullable(),
  summary: z.string().max(500).nullable(),
  change: personalAgentChangeSchema.nullable(),
  decidedBy: personalAgentPersonSchema.nullable(),
  decidedAt: timestampSchema.nullable(),
  createdAt: timestampSchema,
  connectorAccess: z.literal(true).optional(),
  canDecide: z.array(z.enum(["deny", "allow_once", "always_allow", "approve", "turn_on"]))
    .describe("The decisions the caller may make on this request; empty when it is not theirs to decide or already decided."),
}).meta({ ref: "PersonalAgentRequest" })

export const personalAgentRequestListSchema = z.object({
  items: z.array(personalAgentRequestSchema),
}).meta({ ref: "PersonalAgentRequestList" })

export const personalAgentRequestDecisionSchema = z.enum(["deny", "allow_once", "always_allow", "approve", "turn_on"])
  .meta({ ref: "PersonalAgentRequestDecision" })

export const decidePersonalAgentRequestSchema = z.object({
  decision: personalAgentRequestDecisionSchema,
}).strict().meta({ ref: "DecidePersonalAgentRequest" })

export const personalAgentToolSchema = z.object({
  name: z.string().max(128),
  title: z.string().max(240),
  write: z.boolean().describe("False only when the connector says the tool reads and cannot destroy."),
  access: personalAgentAccessSchema.describe("What applies to a run now."),
  chosen: personalAgentAccessSchema.nullable().describe("What the agent's own policy says for this tool, if anything."),
  lockedByOrganization: z.boolean().describe("An admin blocked it for every agent; the agent's policy cannot change that."),
  organizationRule: z.enum(["ask", "allow"]).nullable().default(null)
    .describe("An admin's rule for every agent: \"ask\" always asks first whatever the agent says; \"allow\" is allowed unless the agent says ask or block."),
}).meta({ ref: "PersonalAgentTool" })

export const personalAgentConnectionToolsSchema = z.object({
  connectionId: idSchema,
  name: z.string().max(160),
  available: z.boolean().describe("Whether the caller is connected to it. Tools are listed only then."),
  blocked: z.boolean().describe("The agent's policy blocks the whole connection."),
  onlyChosenTools: z.boolean().default(false)
    .describe("The connection is off apart from the tools picked for the agent: those are the tools whose chosen value is allow or ask."),
  lockedByOrganization: z.boolean(),
  sharedLogin: personalAgentPersonSchema.nullable().default(null)
    .describe("Set when someone lent their own account on this connection to the agent: everyone's runs of the agent act through that person's account here."),
  canShareLogin: z.boolean().default(false)
    .describe("The caller may lend their own account on this connection to the agent, or take it back: the organization allows shared logins, the caller is its owner or a manager and is connected."),
  tools: z.array(personalAgentToolSchema),
}).meta({ ref: "PersonalAgentConnectionTools" })

export const personalAgentSkillSchema = z.object({
  id: idSchema,
  capability: z.string().max(400),
  name: z.string().max(160),
  title: z.string().max(240),
  description: z.string().max(500),
  granted: z.boolean(),
}).meta({ ref: "PersonalAgentSkill" })

export const personalAgentToolCatalogSchema = z.object({
  connections: z.array(personalAgentConnectionToolsSchema),
  skills: z.array(personalAgentSkillSchema).default([]),
}).meta({ ref: "PersonalAgentToolCatalog" })

export const personalAgentPendingChangeSchema = z.object({
  request: personalAgentRequestSchema,
}).meta({ ref: "PersonalAgentPendingChange" })

export const personalAgentMemorySchema = z.object({
  notes: z.string().max(PERSONAL_AGENT_MEMORY_MAX_LENGTH),
  version: z.number().int().nonnegative().describe("Send it back when saving; a save against an older version is refused."),
  updatedAt: timestampSchema.nullable(),
  updatedBy: personalAgentPersonSchema.nullable().describe("The person who last edited the notes; null when the agent wrote them in a run or nothing was written yet."),
  canEdit: z.boolean().describe("The caller is the owner or a manager."),
  routines: z.array(z.object({
    routineId: idSchema,
    name: z.string().max(120),
    state: z.string().max(PERSONAL_AGENT_ROUTINE_STATE_MAX_LENGTH),
    updatedAt: timestampSchema,
  })).describe("What each routine's last run for the owner did."),
}).meta({ ref: "PersonalAgentMemory" })
