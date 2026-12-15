// Copied from different-ai/openwork apps/server/src/connect-skill-catalog.ts @ v0.18.79 (verbatim function bodies).
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
import { z } from "zod";

const SKILL_INDEX_SCHEMA = "https://schemas.agentskills.io/discovery/0.2.0/schema.json";

const skillIndexSchema = z.object({
  $schema: z.literal(SKILL_INDEX_SCHEMA),
  skills: z.array(z.object({
    name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64),
    type: z.literal("skill-md"),
    title: z.string().max(1_024).optional(),
    description: z.string().max(1_024),
    modelDiscovery: z.boolean().optional(),
    marketplaceName: z.string().max(1_024).optional(),
    pluginName: z.string().max(1_024).optional(),
    url: z.string().startsWith("skill://"),
    capability: z.string().regex(/^(?:skill:[^:]+|plugin:[^:]+:[^:]+)$/),
    digest: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(),
    size: z.number().int().nonnegative().optional(),
    setup: z.object({ status: z.string().max(64), message: z.string().max(4_000) }).optional(),
    files: z.array(z.object({
      path: z.string().min(1).max(255),
      digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      size: z.number().int().nonnegative(),
    })).max(500).optional(),
  }).passthrough()),
  delivery: z.enum(["native"]).optional(),
}).passthrough();

// new code: the source keeps both private.
export { SKILL_INDEX_SCHEMA, skillIndexSchema };
