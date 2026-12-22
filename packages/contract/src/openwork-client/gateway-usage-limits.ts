// Copied from different-ai/openwork packages/types/src/den/gateway-usage-limits.ts @ cd51d80 (verbatim function bodies).
// Re-copied at v0.18.81: GatewayUsageResetRequest, gatewayUsageResetRequestSchema. At v0.18.82: the usage status types and schemas.
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Only the status response's and the reset request's schemas are copied: the file's money helpers fail our noUncheckedIndexedAccess.
import { z } from "zod"

export const gatewayUsageTimeframeSchema = z.enum(["day", "week", "month"])
export type GatewayUsageTimeframe = z.infer<typeof gatewayUsageTimeframeSchema>

export type GatewayUsageResetStatus = "pending" | "approved" | "denied" | "expired"
export const gatewayUsageProvenanceSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("organization"),
      assignmentId: z.string(),
      memberId: z.null(),
      teamId: z.null(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("direct"),
      assignmentId: z.string(),
      memberId: z.string(),
      teamId: z.null(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("team"),
      assignmentId: z.string(),
      memberId: z.null(),
      teamId: z.string(),
      teamName: z.string(),
    })
    .strict(),
])
export type GatewayUsageProvenance = z.infer<typeof gatewayUsageProvenanceSchema>
export type GatewayUsageBucket = {
  policyRevision?: number
  provenance?: GatewayUsageProvenance[]
  id: string
  timeframe: GatewayUsageTimeframe
  policyId: string
  policyName: string
  baseAllowanceMicroUsd: number
  extensionMicroUsd: number
  allowanceMicroUsd: number
  usedMicroUsd: number
  remainingMicroUsd: number
  resetAt: string
  hardLimit: boolean
  allowRequestReset: boolean
  canRequestReset: boolean
  resetRequestStatus: GatewayUsageResetStatus | null
  providerId?: string | null
}
export type GatewayUsageState = "unlimited" | "within_limit" | "over_limit" | "blocked"
/** One provider limit that governs the member's requests to that provider. */
export type GatewayProviderUsage = {
  providerId: string
  providerName: string
  state: Exclude<GatewayUsageState, "unlimited">
  buckets: GatewayUsageBucket[]
}
export const gatewayExternalBudgetSchema = z.object({
  providerId: z.string().min(1),
  providerName: z.string().min(1),
  providerKind: z.enum(["truefoundry", "litellm"]),
  mode: z.enum(["delegated", "untracked"]),
  partial: z.literal(true).optional(),
  portalUrl: z.url({ protocol: /^https?$/ }).optional(),
})
export type GatewayExternalBudget = z.infer<typeof gatewayExternalBudgetSchema>

export function gatewayExternalBudgetLabel(budget: Pick<GatewayExternalBudget, "mode" | "providerKind" | "partial">) {
  if (budget.mode === "untracked") return budget.partial ? "Some requests not limited by OpenWork" : "Not limited by OpenWork"
  return budget.providerKind === "truefoundry" ? "Budgets managed in TrueFoundry" : "Provider-managed budgets"
}

export type GatewayUsageStatus = {
  externalBudgets?: GatewayExternalBudget[]
  serverTime: string
  organizationId: string
  memberId: string
  state: "unlimited" | "within_limit" | "over_limit" | "blocked"
  coverage: {
    complete: boolean
    unpricedRequests: number
    quarantinedRequests?: number
    historicalCoverage?: "unknown" | "tracked_since_epoch"
    historicalUnknownReason?:
      | "tracking_not_started"
      | "period_predates_tracking"
      | "legacy_counter"
      | null
    trackingStartedAt?: string | null
    trackingVersion?: number
    captureEnabled?: boolean
    pendingRequests?: number | null
    incompleteRequests?: number
    lastSettlementAt?: string | null
    lastSettlementRequestId?: string | null
    settlementReady?: boolean
  }
  buckets: GatewayUsageBucket[]
  providers?: GatewayProviderUsage[]
}
export type GatewayUsageResetRequest = {
  id: string
  memberId: string
  memberName: string
  memberEmail: string
  bucketId: string
  timeframe: GatewayUsageTimeframe
  policyName: string
  providerId?: string | null
  providerName?: string | null
  reason: string
  status: GatewayUsageResetStatus
  createdAt: string
  reviewedBy: string | null
  reviewedAt: string | null
  baseAllowanceMicroUsd: number
  allowanceMicroUsd: number
  usedMicroUsd: number
  resetAt: string
}
const moneySchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const gatewayUsageBucketSchema: z.ZodType<GatewayUsageBucket> = z.object({
  id: z.string(),
  timeframe: gatewayUsageTimeframeSchema,
  policyId: z.string(),
  policyName: z.string(),
  policyRevision: z.number().int().positive().optional(),
  provenance: z.array(gatewayUsageProvenanceSchema).optional(),
  baseAllowanceMicroUsd: moneySchema,
  extensionMicroUsd: moneySchema,
  allowanceMicroUsd: moneySchema,
  usedMicroUsd: moneySchema,
  remainingMicroUsd: z
    .number()
    .int()
    .min(-Number.MAX_SAFE_INTEGER)
    .max(Number.MAX_SAFE_INTEGER),
  resetAt: z.iso.datetime(),
  hardLimit: z.boolean(),
  allowRequestReset: z.boolean(),
  canRequestReset: z.boolean(),
  resetRequestStatus: z.enum(["pending", "approved", "denied", "expired"]).nullable(),
  providerId: z.string().nullable().optional(),
})
export const gatewayProviderUsageSchema: z.ZodType<GatewayProviderUsage> = z.object({
  providerId: z.string().min(1),
  providerName: z.string(),
  state: z.enum(["within_limit", "over_limit", "blocked"]),
  buckets: z.array(gatewayUsageBucketSchema),
})
export const gatewayUsageStatusSchema: z.ZodType<GatewayUsageStatus> = z.object({
  serverTime: z.iso.datetime(),
  organizationId: z.string(),
  memberId: z.string(),
  state: z.enum(["unlimited", "within_limit", "over_limit", "blocked"]),
  coverage: z.object({
    complete: z.boolean(),
    unpricedRequests: moneySchema,
    quarantinedRequests: moneySchema.optional(),
    historicalCoverage: z.enum(["unknown", "tracked_since_epoch"]).optional(),
    historicalUnknownReason: z
      .enum(["tracking_not_started", "period_predates_tracking", "legacy_counter"])
      .nullable()
      .optional(),
    trackingStartedAt: z.iso.datetime().nullable().optional(),
    trackingVersion: z.number().int().min(0).max(2147483647).optional(),
    captureEnabled: z.boolean().optional(),
    pendingRequests: moneySchema.nullable().optional(),
    incompleteRequests: moneySchema.optional(),
    lastSettlementAt: z.iso.datetime().nullable().optional(),
    lastSettlementRequestId: z.string().nullable().optional(),
    settlementReady: z.boolean().optional(),
  }),
  buckets: z.array(gatewayUsageBucketSchema),
  providers: z.array(gatewayProviderUsageSchema).optional(),
  externalBudgets: z.array(gatewayExternalBudgetSchema).optional(),
})
export const gatewayUsageResetRequestSchema: z.ZodType<GatewayUsageResetRequest> = z.object({
  id: z.string(),
  memberId: z.string(),
  memberName: z.string(),
  memberEmail: z.string(),
  bucketId: z.string(),
  timeframe: gatewayUsageTimeframeSchema,
  policyName: z.string(),
  providerId: z.string().nullable().optional(),
  providerName: z.string().nullable().optional(),
  reason: z.string(),
  status: z.enum(["pending", "approved", "denied", "expired"]),
  createdAt: z.iso.datetime(),
  reviewedBy: z.string().nullable(),
  reviewedAt: z.iso.datetime().nullable(),
  baseAllowanceMicroUsd: moneySchema,
  allowanceMicroUsd: moneySchema,
  usedMicroUsd: moneySchema,
  resetAt: z.iso.datetime(),
})
