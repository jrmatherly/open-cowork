// Copied from different-ai/openwork apps/app/src/react-app/domains/session/surface/connect-capability-inventory.ts @ v0.18.79 (verbatim function bodies). Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Local stub for the source's import: DenPluginConfigObject (from @/app/lib/den), taken from ./den-parsers.
import type { DenPluginConfigObject } from "./den-parsers.js";

function skillTrigger(object: DenPluginConfigObject) {
  const path = object.currentRelativePath?.replaceAll("\\", "/");
  return path?.match(/(?:^|\/)skills?\/([^/]+)\/SKILL\.md$/i)?.[1];
}

// new code: export for accepts.ts; the copied declaration above keeps its original modifiers.
export { skillTrigger };
