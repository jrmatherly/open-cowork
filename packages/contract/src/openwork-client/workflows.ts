// Copied from different-ai/openwork packages/types/src/workflows.ts @ v0.18.81 (verbatim function bodies). Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Only the saved-app schemas the desktop's Artifacts page parses, and what they reference, are copied. No stubs.
import { z } from "zod"

const idSchema = z.string().trim().min(1).max(160)
const digestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/)

export const artifactFreshnessSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("never_run") }),
  z.object({ state: z.literal("fresh"), ageMs: z.number().int().nonnegative() }),
  z.object({
    state: z.literal("stale"),
    ageMs: z.number().int().nonnegative(),
    maxAgeMs: z.number().int().positive(),
  }),
  z.object({
    state: z.literal("needs_attention"),
    ageMs: z.number().int().nonnegative().nullable(),
    lastSuccessfulReceiptId: idSchema.nullable(),
    reason: z.string().trim().min(1).max(2_000),
  }),
])
export type ArtifactFreshness = z.infer<typeof artifactFreshnessSchema>

export const workflowArtifactSchemaVersion = "1" as const
export const workflowArtifactPayloadSchema = z.object({
  schemaVersion: z.literal(workflowArtifactSchemaVersion),
  artifact: z.object({
    title: z.string().trim().min(1).max(255),
    description: z.string().nullable(),
    pluginId: idSchema,
    configObjectId: idSchema,
    configObjectVersionId: idSchema,
    receiptId: idSchema,
    automationRunId: idSchema.nullable(),
    source: z.enum(["manual", "scheduled"]),
    generatedAt: z.string().datetime(),
    resultDigest: digestSchema,
    rendererVersion: z.literal("codemode-markdown-v1"),
    freshness: artifactFreshnessSchema,
  }),
  data: z.unknown(),
})

export const generatedArtifactViewCspSchema = z.object({
  connectDomains: z.array(z.string()).length(0),
  resourceDomains: z.array(z.string()).length(0),
  frameDomains: z.array(z.string()).length(0),
  baseUriDomains: z.array(z.string()).length(0),
})

export const generatedArtifactViewBuildDiagnosticSchema = z.object({
  level: z.enum(["error", "warning"]),
  message: z.string().trim().min(1).max(4_000),
  line: z.number().int().positive().nullable(),
  column: z.number().int().nonnegative().nullable(),
})

export const generatedArtifactViewRevisionSchema = z.object({
  id: idSchema,
  artifactViewId: idSchema,
  resourceUri: z.string().startsWith("ui://openwork/artifacts/"),
  buildStatus: z.enum(["ready", "failed"]),
  sourceDigest: digestSchema,
  resourceDigest: digestSchema.nullable(),
  outputSchemaDigest: digestSchema,
  csp: generatedArtifactViewCspSchema,
  diagnostics: z.array(generatedArtifactViewBuildDiagnosticSchema),
  compilerName: z.string().trim().min(1),
  compilerVersion: z.string().trim().min(1),
  reactVersion: z.string().trim().min(1),
  compiledHtmlBytes: z.number().int().nonnegative().nullable(),
  retiredAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
})

export const generatedArtifactViewSchema = z.object({
  dataMode: z.enum(["live", "snapshot"]).optional(),
  id: idSchema,
  configObjectId: idSchema,
  title: z.string().trim().min(1).max(255),
  description: z.string().trim().max(2_000).nullable(),
  status: z.enum(["active", "retired"]),
  activeRevisionId: idSchema.nullable(),
  useInWorkflow: z.boolean().optional(),
  revisions: z.array(generatedArtifactViewRevisionSchema),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
})

export const savedAppSummarySchema = z.object({
  view: generatedArtifactViewSchema,
  workflowTitle: z.string(),
  canManage: z.boolean(),
  onDashboard: z.boolean(),
})

export const savedAppDetailSchema = savedAppSummarySchema.extend({
  revision: generatedArtifactViewRevisionSchema.nullable(),
  html: z.string().nullable(),
  payload: workflowArtifactPayloadSchema.nullable(),
  previewNotice: z.string().nullable(),
  runError: z.record(z.string(), z.unknown()).optional(),
})
