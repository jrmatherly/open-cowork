// Copied from different-ai/openwork apps/server/src/opencode-plugins/openwork-cloud-agents-v2.ts @ v0.18.81 (verbatim function bodies).
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
import { z } from "zod";

const agentSchema = z.object({
  pluginId: z.string().regex(/^plg_[a-z0-9]+$/),
  configObjectId: z.string().regex(/^cob_[a-z0-9]+$/),
  name: z.string().trim().min(1),
  pluginName: z.string(),
  description: z.string(),
  instructions: z.string().trim().min(1),
  mode: z.enum(["primary", "subagent", "all"]),
});

export { agentSchema as pluginAgentSchema };
