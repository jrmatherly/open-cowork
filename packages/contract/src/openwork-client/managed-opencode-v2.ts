// Copied from different-ai/openwork apps/server/src/managed-opencode-v2.ts @ v0.18.81 (verbatim function bodies). Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Local stubs: isRecord (the source defines its own at :114, the same body as ./den-parsers') and
// EngineV2PermissionRule (the source imports it from apps/server/src/agent-permission-engine.ts:69).
import { isRecord } from "./den-parsers.js";

// new code: the source's effect is AgentPermissionDecision; its union (packages/types/src/den/agent-permissions.ts:43) is inlined.
type EngineV2PermissionRule = { action: string; resource: string; effect: "allow" | "ask" | "deny" };

function isEngineV2PermissionRule(value: unknown): value is EngineV2PermissionRule {
  return isRecord(value) && typeof value.action === "string" && typeof value.resource === "string"
    && (value.effect === "allow" || value.effect === "ask" || value.effect === "deny");
}

// new code: export for accepts.ts; the copied declaration above keeps its original modifiers.
export { isEngineV2PermissionRule };
