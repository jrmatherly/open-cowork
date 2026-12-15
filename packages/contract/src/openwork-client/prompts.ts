// Copied from different-ai/openwork packages/types/src/den/prompts.ts @ v0.18.79 (verbatim function bodies).
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Only the member prompt response schemas are copied. No local stubs.
import { z } from "zod"

export const ORG_PROMPT_MAX_LENGTH = 20_000

export const ORG_PROMPT_SOURCES = ["organization", "team", "member"] as const
export type OrgPromptSource = (typeof ORG_PROMPT_SOURCES)[number]

export const memberPromptSchema = z
  .object({
    id: z.string(),
    source: z.enum(ORG_PROMPT_SOURCES),
    teamName: z.string().optional(),
    content: z.string(),
  })
  .meta({ ref: "MemberPrompt" })
export type MemberPrompt = z.infer<typeof memberPromptSchema>

export const memberPromptsSchema = z
  .object({
    prompts: z.array(memberPromptSchema),
  })
  .meta({ ref: "MemberPrompts" })
export type MemberPrompts = z.infer<typeof memberPromptsSchema>
