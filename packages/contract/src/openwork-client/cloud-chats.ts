// Copied from different-ai/openwork packages/types/src/den/remote-sessions.ts @ v0.18.81 (verbatim function bodies).
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Lines 1 and 12-163 only; scripts/drift.mjs checks both blocks against the source.
import { z } from "zod"

export const cloudChatSessionIdSchema = z.string().max(240).regex(/^ses_[a-zA-Z0-9]+$/)
export const cloudChatSchema = z.object({
  sessionId: cloudChatSessionIdSchema,
  title: z.string(),
})
export type CloudChat = z.infer<typeof cloudChatSchema>
export const cloudChatListSchema = z.object({
  chats: z.array(cloudChatSchema),
  nextCursor: z.string().nullable(),
})
export const createCloudChatSchema = z.object({
  sessionId: z.string().regex(/^ses_[a-f0-9]{32}$/),
  title: z.string().trim().min(1).max(120),
}).strict()

export const CLOUD_CHAT_MAX_FILES = 20
export const CLOUD_CHAT_MAX_FILE_BYTES = 20 * 1024 * 1024
const cloudChatMaxBase64Length = Math.ceil(CLOUD_CHAT_MAX_FILE_BYTES / 3) * 4

function base64ByteLength(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0
  return (data.length / 4) * 3 - padding
}

const cloudChatFileDataSchema = z.string().max(cloudChatMaxBase64Length).refine((data) => {
  if (data.length % 4 !== 0 || data.length > cloudChatMaxBase64Length || base64ByteLength(data) > CLOUD_CHAT_MAX_FILE_BYTES) return false
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return false
  if (data.endsWith("==")) return "AQgw".includes(data.charAt(data.length - 3))
  if (data.endsWith("=")) return "AEIMQUYcgkosw048".includes(data.charAt(data.length - 2))
  return true
}, "Expected standard base64 data within the Cloud chat file size limit.")

export const cloudChatFileInfoSchema = z.object({
  name: z.string().min(1).max(255).refine((name) => (
    !["", ".", ".."].includes(name.trim()) &&
    !/[/\\<>:"|?*\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(name)
  ), "Expected a safe file name without a path or line breaks."),
  mime: z.string().max(255)
    .regex(/^[a-z0-9][a-z0-9!$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!$&^_.+-]{0,126}$/i, "Expected a MIME type without parameters or URL fragments.")
    .toLowerCase(),
}).meta({ ref: "CloudChatFileInfo" })
export type CloudChatFileInfo = z.infer<typeof cloudChatFileInfoSchema>

export const cloudChatFileSchema = z.strictObject({
  ...cloudChatFileInfoSchema.shape,
  data: cloudChatFileDataSchema,
}).meta({ ref: "CloudChatFile" })
export type CloudChatFile = z.infer<typeof cloudChatFileSchema>

export const cloudChatFilesSchema = z.array(cloudChatFileSchema).max(CLOUD_CHAT_MAX_FILES).refine((files) => (
  files.reduce((bytes, file) => bytes + base64ByteLength(file.data), 0) <= CLOUD_CHAT_MAX_FILE_BYTES
), "Cloud chat attachments cannot exceed 20 MiB in total.")

export const cloudChatAgentSchema = z.enum(["build", "plan"])
const cloudChatUnsafeText = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u

export const cloudChatModelIdSchema = z.string()
  .refine(id => !cloudChatUnsafeText.test(id), "Expected a model ID without control characters or line breaks.")
  .trim()
  .max(240)
  .regex(/^(?:[a-z0-9_][a-z0-9_.+-]*\/)*[a-z0-9_][a-z0-9_.+-]*(?::[a-z0-9_][a-z0-9_.+-]*)?$/i, "Expected a model ID, not a URL or path.")
  .refine(id => !Object.hasOwn(Object.prototype, id) && id !== "prototype", "Expected a usable model ID.")

const cloudChatModelLabelSchema = z.string()
  .refine(label => !cloudChatUnsafeText.test(label), "Expected a label without control characters or line breaks.")
  .trim()
  .min(1)
  .max(240)

export const cloudChatModelSchema = z.object({
  id: cloudChatModelIdSchema,
  name: cloudChatModelLabelSchema,
  provider: cloudChatModelLabelSchema.optional(),
  protocol: z.enum(["openai", "openai-responses", "anthropic", "google"]),
}).meta({ ref: "CloudChatModel" })
export type CloudChatModel = z.infer<typeof cloudChatModelSchema>

export const cloudChatComposerSchema = z.object({
  modelId: cloudChatModelIdSchema,
  agents: z.array(cloudChatAgentSchema).length(2).refine(agents => agents[0] === "build" && agents[1] === "plan"),
  models: z.array(cloudChatModelSchema).min(1).optional(),
}).superRefine(({ modelId, models }, ctx) => {
  if (!models) return
  const ids = new Set(models.map(model => model.id))
  if (ids.size !== models.length) {
    ctx.addIssue({ code: "custom", path: ["models"], message: "Expected unique Cloud chat model IDs." })
  }
  if (!ids.has(modelId)) {
    ctx.addIssue({ code: "custom", path: ["modelId"], message: "Expected the default model to be in the catalog." })
  }
}).meta({ ref: "CloudChatComposer" })
export type CloudChatComposer = z.infer<typeof cloudChatComposerSchema>

export const cloudChatTurnSchema = z.object({
  promptContext: z.string().min(1).max(100_000).optional(),
  prompt: z.string().min(1).max(100_000).refine((prompt) => prompt.trim() !== "", "Expected a nonempty prompt."),
  files: cloudChatFilesSchema.optional(),
  agent: cloudChatAgentSchema.optional(),
  model: z.strictObject({
    providerId: z.literal("openwork"),
    modelId: cloudChatModelIdSchema,
  }).optional(),
}).meta({ ref: "CloudChatTurn" })
export type CloudChatTurn = z.infer<typeof cloudChatTurnSchema>

const cloudChatMessageIdSchema = z.string().regex(/^msg_[a-zA-Z0-9_-]{1,236}$/)
export const cloudChatLiveCursorSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)
export const cloudChatLiveReplySchema = z.strictObject({
  cursor: cloudChatLiveCursorSchema,
  reply: z.strictObject({
    messageId: cloudChatMessageIdSchema,
    text: z.string().max(32_768),
  }).nullable(),
}).meta({ ref: "CloudChatLiveReply" })
export type CloudChatLiveReply = z.infer<typeof cloudChatLiveReplySchema>

const cloudChatComputerIdSchema = z.string().min(1).max(160)
const cloudChatBindingRevisionSchema = z.string().min(1).max(240)
const cloudConversationIdSchema = z.string().startsWith("conv_").min(6)

export const cloudConversationSchema = z.object({
  id: cloudConversationIdSchema,
  organizationId: z.string().min(1),
  createdBy: z.string().min(1),
  projectId: z.null(),
  runtimeHome: z.literal("workerd"),
  nativeSessionId: cloudChatSessionIdSchema,
  visibility: z.literal("private"),
}).meta({ ref: "CloudConversation" })
export type CloudConversation = z.infer<typeof cloudConversationSchema>

export const cloudRunSchema = z.object({
  id: z.string().startsWith("run_").min(5),
  conversationId: cloudConversationIdSchema,
  sessionId: cloudChatSessionIdSchema,
  messageId: cloudChatMessageIdSchema,
  requestedBy: z.string().min(1),
  computerId: cloudChatComputerIdSchema.nullable(),
  computerLabel: z.string().nullable(),
  bindingRevision: cloudChatBindingRevisionSchema.nullable(),
  folder: z.string().nullable(),
  modelId: cloudChatModelIdSchema.optional(),
  status: z.enum(["queued", "running", "waiting", "completed", "failed", "cancelled", "unknown"]),
  createdAt: z.iso.datetime(),
}).meta({ ref: "CloudRun" })
export type CloudRun = z.infer<typeof cloudRunSchema>

export const cloudChatRunsSchema = z.object({
  conversation: cloudConversationSchema,
  runs: z.array(cloudRunSchema).max(100),
}).meta({ ref: "CloudChatRuns" })
export type CloudChatRuns = z.infer<typeof cloudChatRunsSchema>
