// Copied from different-ai/openwork packages/types/src/den/mcp-registration.ts @ v0.18.81 (verbatim function bodies).
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Only the registration status enum is copied. No local stubs.
import { z } from "zod"

export const MCP_REGISTRATION_STATUSES = [
  "client_metadata",
  "dynamic_open",
  "dynamic_refused",
  "requires_client",
  "no_auth",
  "unknown",
] as const
export type McpRegistrationStatus = (typeof MCP_REGISTRATION_STATUSES)[number]

export const mcpRegistrationStatusSchema = z.enum(MCP_REGISTRATION_STATUSES)
