// Copied from different-ai/openwork packages/types/src/computer-sharing.ts @ v0.18.82 (verbatim function bodies).
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Only the sharing settings a target checks an assignment against are copied. No local stubs.
import { z } from "zod"
import { computerFolderSchema } from "./computers.js"

const sharingSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("computer"), id: z.string() }),
  z.strictObject({ kind: z.literal("workbot") }),
])

export const computerSharingSettingsSchema = z.strictObject({
  enabled: z.boolean(),
  folders: z.array(z.strictObject({ path: computerFolderSchema, access: z.enum(["read", "edit"]) })).max(32).refine(
    (folders) => new Set(folders.map(({ path }) => path)).size === folders.length,
    "List each shared folder only once.",
  ),
  sources: z.array(sharingSourceSchema).max(16).refine(
    (sources) => new Set(sources.map((source) => source.kind === "workbot" ? "workbot" : `computer:${source.id}`)).size === sources.length,
    "List each source only once.",
  ),
}).meta({ ref: "ComputerSharingSettings" })
export type ComputerSharingSettings = z.infer<typeof computerSharingSettingsSchema>
