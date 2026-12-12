import { OCW_PROVIDER_ID, renderRemoteConfig } from "@open-cowork/core";
import { MCP_TOOLS_URL } from "../mcp/tokens.js";
import { OCW_LLM_PUBLIC_PATH, workloadOrigin } from "../models/offered.js";

/**
 * Drops `instructions` URLs on the public origin: a workspace reaches the org
 * only through the workload port, so OpenCode could not fetch them.
 */
function withoutPublicInstructions(
  published: object | null,
  publicUrl: string,
  log: (line: string) => void,
): object | null {
  if (published === null || !("instructions" in published)) return published;
  const { instructions } = published;
  if (!Array.isArray(instructions)) return published;
  const origin = new URL(publicUrl).origin;
  const kept = instructions.filter(
    (u) =>
      !(
        typeof u === "string" &&
        URL.canParse(u) &&
        new URL(u).origin === origin
      ),
  );
  const dropped = instructions.length - kept.length;
  if (dropped > 0) log(`workspace: dropped ${dropped} instructions url(s)`);
  return { ...published, instructions: kept };
}

/**
 * The `opencode.json` a workspace pod mounts: models and tools on the workload port, keys read from the pod env.
 * `enabled_providers` is set last: OpenCode's built-in provider offers free hosted models, and a workspace
 * must offer only the org's.
 */
export function buildWorkspaceOpenCodeConfig(
  input: {
    publicUrl: string;
    models: string[];
    published: object | null;
    toolsEnabled: boolean;
  },
  log: (line: string) => void,
): object {
  const origin = workloadOrigin(input.publicUrl);
  const cfg = renderRemoteConfig({
    baseURL: new URL(OCW_LLM_PUBLIC_PATH, origin).href,
    models: input.models,
    published: withoutPublicInstructions(input.published, input.publicUrl, log),
    tools: input.toolsEnabled
      ? { url: MCP_TOOLS_URL(origin), token: "{env:COWORK_MCP_TOKEN}" }
      : null,
  });
  return { ...cfg, enabled_providers: [OCW_PROVIDER_ID] };
}
