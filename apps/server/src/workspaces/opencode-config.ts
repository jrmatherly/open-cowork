import {
  OCW_PROVIDER_ID,
  OCW_TOOLS_MCP_ID,
  renderRemoteConfig,
} from "@open-cowork/core";
import { MCP_TOOLS_URL } from "../mcp/tokens.js";
import { OCW_LLM_PUBLIC_PATH, workloadOrigin } from "../models/offered.js";
import { KEY_FILE, MCP_TOKEN_FILE, OPENCODE_DIR } from "./render.js";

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

/** A `{file:}` reference to a mounted key: OpenCode v2 passes the engine only an env allowlist. */
const fileRef = (name: string) => `{file:${OPENCODE_DIR}/${name}}`;

/** Where openwork-server installs its own v2 plugins in a workspace (measured on 0.18.76; re-check on a bump). */
const OPENWORK_V2_PLUGINS = "/data/.config/openwork/opencode-v2/state";

/**
 * Managed policies (OpenCode 2.x; `/etc/opencode` outranks project config): only the org's
 * tools server and model provider, two of openwork's own plugins, no skills or integrations.
 * The last matching rule wins, so each allow follows its deny. A plugin allow is an exact
 * absolute directory: `*` crosses `/` and would admit a member-written plugin dir. The allowed dirs
 * are themselves member-writable, so this is hygiene against stray plugins, not a security boundary.
 */
const WORKSPACE_POLICIES = [
  { action: "mcp.use", resource: "*", effect: "deny" },
  { action: "mcp.use", resource: OCW_TOOLS_MCP_ID, effect: "allow" },
  { action: "provider.use", resource: "*", effect: "deny" },
  { action: "provider.use", resource: OCW_PROVIDER_ID, effect: "allow" },
  { action: "plugin.use", resource: "*", effect: "deny" },
  ...["visible-reasoning", "mcp-results"].map((name) => ({
    action: "plugin.use",
    resource: `${OPENWORK_V2_PLUGINS}/${name}-plugin`,
    effect: "allow",
  })),
  { action: "skill.use", resource: "*", effect: "deny" },
  { action: "integration.connect", resource: "*", effect: "deny" },
];

/** The `opencode.json` a workspace pod mounts: models and tools on the workload port, keys read from mounted files. */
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
    apiKey: fileRef(KEY_FILE),
    models: input.models,
    published: withoutPublicInstructions(input.published, input.publicUrl, log),
    tools: input.toolsEnabled
      ? { url: MCP_TOOLS_URL(origin), token: fileRef(MCP_TOKEN_FILE) }
      : null,
  });
  // Managed values outrank a member's project config on v2; v1 ignored project config entirely.
  return { ...cfg, share: "disabled", policies: WORKSPACE_POLICIES };
}
