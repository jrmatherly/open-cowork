// Copied from different-ai/openwork packages/types/src/connection-action-app.ts @ v0.18.82 (verbatim function bodies).
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Only the native connect card's payload is copied. No local stubs.
import { z } from "zod"

const idSchema = z.string().trim().min(1).max(160)

export const connectionActionAppSchemaVersion = "1" as const

/**
 * Data contract for the native connection card: one live
 * status report for one Connect connection, including the exact human action
 * (sign in, admin setup, provider fix) that unblocks it. `connected` is the
 * healthy probe result; the other states mirror the gateway's
 * ExternalConnectionStatus steering.
 */
export const connectionActionPayloadSchema = z.object({
  schemaVersion: z.literal(connectionActionAppSchemaVersion),
  connectionId: idSchema,
  connectionName: z.string().trim().min(1).max(255),
  state: z.enum(["connected", "needs_connection", "reauth_required", "provider_error"]),
  actor: z.enum([
    "member",
    "organization_admin",
    "provider_admin",
    "network_admin",
    "openwork",
  ]).nullable(),
  message: z.string().trim().min(1).max(2_000),
  action: z.object({
    type: z.enum([
      "connect",
      "reconnect",
      "update_credentials",
      "inspect_connection",
      "fix_provider",
      "fix_network",
      "contact_openwork",
    ]),
    label: z.string().trim().min(1).max(255),
    surface: z.enum([
      "openwork_your_connections",
      "openwork_organization_connections",
      "provider_admin_console",
      "network_infrastructure",
      "openwork_support",
    ]),
    url: z.string().url().optional(),
  }).nullable(),
})

export type ConnectionActionPayload = z.infer<typeof connectionActionPayloadSchema>
