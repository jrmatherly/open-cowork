// Copied from different-ai/openwork packages/types/src/den/gateway-member-usage.ts @ v0.18.79 (verbatim function bodies).
// Re-copied at v0.18.82: gatewayMemberUsageResponseSchema, GatewayMemberUsageResponse.
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Only the response schemas are copied. Local stub: GatewayUsageResponse (from @openwork/types/den/gateway-usage), typed here from the report schema it annotates.
import { z } from "zod"
import { gatewayExternalBudgetSchema } from "./gateway-usage-limits.js"

type GatewayUsageResponse = {
  usage: {
    groupBy: "model" | "team" | "person"
    days: number
    from: string
    to: string
    timezone: "UTC"
    emptyReason?: "no_teams"
    requestCount?: number
    uncountableRequests?: {
      ok: number | null
      upstream_error: number | null
      upstream_unreachable: number | null
      client_aborted: number | null
      rejected: number | null
    }
    totalTokens: number
    unreportedRequests: number | null
    totalCostMicroUsd: number
    unpricedRequests: number | null
    series: { id: string; label: string }[]
    daily: {
      date: string
      totalTokens: number
      values: Record<string, number>
      totalCostMicroUsd: number
      costValues: Record<string, number | null>
    }[]
    filterOptions: { id: string; label: string }[]
  }
}

const countSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const identitySchema = z.object({ id: z.string().min(1), label: z.string().min(1) })
const nullableCount = countSchema.nullable()

/** One member's usage by model, in the same shape as `GatewayUsageResponse["usage"]`. */
export const gatewayMemberUsageReportSchema: z.ZodType<GatewayUsageResponse["usage"]> = z.object({
  groupBy: z.enum(["model", "team", "person"]),
  days: z.number().int().min(1).max(366),
  from: z.iso.date(),
  to: z.iso.date(),
  timezone: z.literal("UTC"),
  emptyReason: z.literal("no_teams").optional(),
  requestCount: countSchema.optional(),
  uncountableRequests: z.object({
    ok: nullableCount, upstream_error: nullableCount, upstream_unreachable: nullableCount,
    client_aborted: nullableCount, rejected: nullableCount,
  }).optional(),
  totalTokens: countSchema,
  unreportedRequests: nullableCount,
  totalCostMicroUsd: countSchema,
  unpricedRequests: nullableCount,
  series: z.array(identitySchema),
  daily: z.array(z.object({
    date: z.iso.date(),
    totalTokens: countSchema,
    values: z.record(z.string(), countSchema),
    totalCostMicroUsd: countSchema,
    costValues: z.record(z.string(), nullableCount),
  })),
  filterOptions: z.array(identitySchema),
})

export const gatewayMemberTokenMixSchema = z.object({
  seriesId: z.string().min(1),
  measuredRequests: countSchema,
  uncachedInputTokens: countSchema,
  outputTokens: countSchema,
  cacheReadTokens: countSchema,
  cacheWriteTokens: countSchema,
})

const priceSchema = z.number().min(0).max(1_000_000)
const basePriceSchema = z.object({
  input: priceSchema,
  output: priceSchema,
  cacheRead: priceSchema.nullable(),
  cacheWrite: priceSchema.nullable(),
})
/** A listed price in USD per 1M tokens, which is also micro-USD per token. */
export const gatewayListedPriceSchema = basePriceSchema.extend({
  contextTiers: z.array(basePriceSchema.extend({ above: countSchema })),
})
export type GatewayListedPrice = z.infer<typeof gatewayListedPriceSchema>

export const gatewayMemberModelSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  providerName: z.string().min(1),
  providerId: z.string().min(1),
  upstreamModelId: z.string().min(1),
  seriesId: z.string().min(1),
  price: gatewayListedPriceSchema.nullable(),
})

export const gatewayMemberUsageResponseSchema = z.object({
  usage: gatewayMemberUsageReportSchema,
  tokenMix: z.array(gatewayMemberTokenMixSchema),
  models: z.array(gatewayMemberModelSchema),
  providerManagedBudgets: z.array(z.object({ id: z.string().min(1), name: z.string().min(1) })).optional(),
  externalBudgets: z.array(gatewayExternalBudgetSchema).optional(),
})
export type GatewayMemberUsageResponse = z.infer<typeof gatewayMemberUsageResponseSchema>
