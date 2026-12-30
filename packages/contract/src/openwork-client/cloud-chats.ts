// Copied from different-ai/openwork packages/types/src/den/remote-sessions.ts @ v0.18.84 (verbatim function bodies).
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Lines 1 and 25-261 only; scripts/drift.mjs checks both blocks against the source.
import { z } from "zod"

export const cloudChatSessionIdSchema = z.string().max(240).regex(/^ses_[a-zA-Z0-9]+$/)
export const isDelegatedChatId = (id: string) => /^ses_owcloud[a-f0-9]{32}$/.test(id)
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
export const CLOUD_CHAT_INLINE_BASE64_LIMIT = 5 * 1024 * 1024
export const CLOUD_CHAT_PREVIEW_BASE64_LIMIT = 1024 * 1024
export const isCloudChatImage = (mime: string) => /^image\/(?:png|jpeg|webp|gif)$/i.test(mime)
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

const cloudChatFileNameSchema = z.string().min(1).max(255).refine((name) => (
  !["", ".", ".."].includes(name.trim()) &&
  !/[/\\<>:"|?*\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(name)
), "Expected a safe file name without a path or line breaks.")

export const CLOUD_CHAT_MAX_PATH_LENGTH = 512
export const CLOUD_CHAT_MAX_PATH_SEGMENTS = 16

export const cloudChatFilePathSchema = z.string().min(1).max(CLOUD_CHAT_MAX_PATH_LENGTH).refine((path) => {
  const segments = path.split("/")
  return segments.length <= CLOUD_CHAT_MAX_PATH_SEGMENTS && segments.every(segment => cloudChatFileNameSchema.safeParse(segment).success)
}, "Expected a relative path with forward slashes and no empty, . or .. segments.")

const cloudChatFileInfoShape = {
  name: cloudChatFileNameSchema,
  path: cloudChatFilePathSchema.optional(),
  mime: z.string().max(255)
    .regex(/^[a-z0-9][a-z0-9!$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!$&^_.+-]{0,126}$/i, "Expected a MIME type without parameters or URL fragments.")
    .toLowerCase(),
}

function pathEndsWithName({ name, path }: { name: string; path?: string }): boolean {
  return path === undefined || path.slice(path.lastIndexOf("/") + 1) === name
}
const pathNameMismatch = { path: ["path"], message: "Expected the path to end with the file name." }

export const cloudChatFileInfoSchema = z.object(cloudChatFileInfoShape)
  .refine(pathEndsWithName, pathNameMismatch)
  .meta({ ref: "CloudChatFileInfo" })
export type CloudChatFileInfo = z.infer<typeof cloudChatFileInfoSchema>

export const cloudChatStoredFileInfoSchema = z.object({ name: z.string(), mime: z.unknown() })
  .transform(({ name, mime }): { name: string; mime: unknown; path?: string } => (
    name.includes("/") ? { name: name.slice(name.lastIndexOf("/") + 1), path: name, mime } : { name, mime }
  ))
  .pipe(cloudChatFileInfoSchema)

export function cloudChatStoredFileName(file: Pick<CloudChatFileInfo, "name" | "path">): string {
  return file.path ?? file.name
}

export const cloudChatFileSchema = z.strictObject({
  ...cloudChatFileInfoShape,
  data: cloudChatFileDataSchema,
}).refine(pathEndsWithName, pathNameMismatch).meta({ ref: "CloudChatFile" })
export type CloudChatFile = z.infer<typeof cloudChatFileSchema>

export const cloudChatFilesSchema = z.array(cloudChatFileSchema).max(CLOUD_CHAT_MAX_FILES).refine((files) => (
  files.reduce((bytes, file) => bytes + base64ByteLength(file.data), 0) <= CLOUD_CHAT_MAX_FILE_BYTES
), "Cloud chat attachments cannot exceed 20 MiB in total.").refine((files) => {
  const paths = files.flatMap(({ path }) => path === undefined ? [] : [path])
  return new Set(paths).size === paths.length
}, "Expected each attachment path only once.")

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

export const cloudChatVariantIdSchema = z.string().regex(/^[a-z0-9_-]{1,40}$/)

export const cloudChatModelSchema = z.object({
  id: cloudChatModelIdSchema,
  name: cloudChatModelLabelSchema,
  provider: cloudChatModelLabelSchema.optional(),
  protocol: z.enum(["openai", "openai-responses", "anthropic", "google"]),
  variants: z.array(z.object({ id: cloudChatVariantIdSchema })).max(40).optional(),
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
const cloudChatWithdrawnInboxIdsSchema = z.array(cloudChatMessageIdSchema).max(50)
export const cloudChatInterruptRequestSchema = z.strictObject({
  withdrawInboxIds: cloudChatWithdrawnInboxIdsSchema.refine(ids => new Set(ids).size === ids.length).optional(),
})
export const cloudChatInterruptReceiptSchema = z.strictObject({
  interrupted: z.boolean(),
  withdrawnInboxIds: cloudChatWithdrawnInboxIdsSchema,
})
export const cloudChatDeliverySchema = z.enum(["queue", "steer"])
export const cloudChatDeliveryReceiptSchema = z.union([
  z.strictObject({ queued: z.literal(true), messageId: cloudChatMessageIdSchema, position: z.number().int().positive() }),
  z.strictObject({ steered: z.literal(true), messageId: cloudChatMessageIdSchema }),
]).meta({ ref: "CloudChatDeliveryReceipt" })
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
export const CLOUD_CHAT_MANAGED_COMPUTER_ID = "managed"
export const cloudChatSandboxIdSchema = z.string().regex(/^sandbox_[a-f0-9]{64}(?:_rdv_[0-9a-z]{26})?$/)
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
  reason: z.enum(["cell_restarted", "interrupted"]).optional(),
  createdAt: z.iso.datetime(),
}).meta({ ref: "CloudRun" })
export type CloudRun = z.infer<typeof cloudRunSchema>

export const cloudChatRunsSchema = z.object({
  conversation: cloudConversationSchema,
  runs: z.array(cloudRunSchema).max(100),
}).meta({ ref: "CloudChatRuns" })
export type CloudChatRuns = z.infer<typeof cloudChatRunsSchema>

export const cloudChatComputersSchema = z.object({
  computers: z.array(z.object({
    id: cloudChatComputerIdSchema,
    label: z.string(),
    online: z.boolean(),
    folder: z.string(),
    kind: z.enum(["member_machine", "local_sandbox", "cloud_sandbox"]).optional(),
    startsWhenNeeded: z.boolean().optional(),
  })),
}).meta({ ref: "CloudChatComputers" })
export type CloudChatComputers = z.infer<typeof cloudChatComputersSchema>

export const cloudChatApprovalSchema = z.enum(["auto", "ask"])
export type CloudChatApproval = z.infer<typeof cloudChatApprovalSchema>

export const cloudChatSelectionSchema = z.strictObject({
  computerId: cloudChatComputerIdSchema.nullable(),
  revision: cloudChatBindingRevisionSchema.nullable(),
  approval: cloudChatApprovalSchema.optional(),
}).meta({ ref: "CloudChatSelection" })
export type CloudChatSelection = z.infer<typeof cloudChatSelectionSchema>

export const cloudChatBindingSchema = z.object({
  ...cloudChatSelectionSchema.shape,
  label: z.string().nullable(),
  folder: z.string().nullable(),
}).meta({ ref: "CloudChatBinding" })
export type CloudChatBinding = z.infer<typeof cloudChatBindingSchema>
