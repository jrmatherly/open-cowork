import {
  OCW_PROVIDER_ID,
  OCW_TOOLS_MCP_ID,
  type OrgAgentConfig,
  renderRemoteConfig,
} from "@open-cowork/core";
import { MCP_TOOLS_URL } from "../mcp/tokens.js";
import { OCW_LLM_PUBLIC_PATH, workloadOrigin } from "../models/offered.js";
import { WEBSEARCH_PROVIDER_ID, websearchConfig } from "../websearch/plugin.js";
import {
  KEY_FILE,
  MCP_TOKEN_FILE,
  OPENCODE_DIR,
  WEBSEARCH_DIR,
} from "./render.js";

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

/** The member's workspace folder: the engine's working directory in the pod. */
const WORKSPACE_DIR = "/data/workspace";

/** Skills the workspace image ships; they call the org's tools. */
const IMAGE_SKILLS_DIR = "/usr/local/share/open-cowork/skills";

/** Where openwork-server installs its own v2 plugins in a workspace (measured on 0.18.82; re-check on a bump). */
const OPENWORK_V2_PLUGINS = "/data/.config/openwork/opencode-v2/state";

const allowOpenworkPlugin = (name: string) => ({
  action: "plugin.use",
  resource: `${OPENWORK_V2_PLUGINS}/${name}-plugin`,
  effect: "allow",
});

/**
 * Managed policies (OpenCode 2.x; `/etc/opencode` outranks project config): only the org's
 * tools server and model provider, two of openwork's own plugins (a third with app pages) and the org's web search, no integrations.
 * The last matching rule wins, so each allow follows its deny. A plugin allow is an exact
 * absolute directory: `*` crosses `/` and would admit a member-written plugin dir. openwork's
 * dirs are member-writable, so for them this is hygiene, not a security boundary.
 * Only provider `cowork` searches: the built-in ones (keyless Exa and others) are never offered.
 */
const WORKSPACE_POLICIES = [
  { action: "mcp.use", resource: "*", effect: "deny" },
  { action: "mcp.use", resource: OCW_TOOLS_MCP_ID, effect: "allow" },
  { action: "provider.use", resource: "*", effect: "deny" },
  { action: "provider.use", resource: OCW_PROVIDER_ID, effect: "allow" },
  { action: "plugin.use", resource: "*", effect: "deny" },
  ...["visible-reasoning", "mcp-results"].map(allowOpenworkPlugin),
  { action: "plugin.use", resource: WEBSEARCH_DIR, effect: "allow" },
  { action: "websearch.use", resource: "*", effect: "deny" },
  { action: "websearch.use", resource: WEBSEARCH_PROVIDER_ID, effect: "allow" },
  { action: "integration.connect", resource: "*", effect: "deny" },
  // Asks before each GitHub tool not named like a read, one GitHub adds later included, and offers no lasting
  // "Always allow". It holds the agent, not a shell command that uses the mounted tools token.
  {
    action: "experimental.tool.auto",
    resource: "tools_github_*",
    effect: "deny",
  },
  ...["get_*", "list_*", "search_*", "*_get:*", "*_list:*", "*_read:*"].map(
    (name) => ({
      action: "experimental.tool.auto",
      resource: `tools_github_${name}`,
      effect: "allow",
    }),
  ),
  {
    action: "experimental.tool.auto",
    resource: "tools_github_mark_*",
    effect: "deny",
  },
];

/** The `opencode.json` a workspace pod mounts: models and tools on the workload port, keys read from mounted files. */
export function buildWorkspaceOpenCodeConfig(
  input: {
    publicUrl: string;
    models: string[];
    published: object | null;
    toolsEnabled: boolean;
    /** An app page is vetted, so openwork's app page plugin may load. With none vetted it would only show error cards. */
    appPages?: boolean;
    /** The fetched org skill set, listed last: the later entry wins an id clash with a member's skill. */
    orgSkillsDir?: string;
    orgAgents?: Readonly<Record<string, OrgAgentConfig>>;
  },
  log: (line: string) => void,
): object {
  const origin = workloadOrigin(input.publicUrl);
  const mcpUrl = MCP_TOOLS_URL(origin);
  const cfg = renderRemoteConfig({
    baseURL: new URL(OCW_LLM_PUBLIC_PATH, origin).href,
    apiKey: fileRef(KEY_FILE),
    models: input.models,
    published: withoutPublicInstructions(input.published, input.publicUrl, log),
    tools: input.toolsEnabled
      ? { url: mcpUrl, token: fileRef(MCP_TOKEN_FILE) }
      : null,
    orgAgents: input.orgAgents,
  });
  // Project config stays off (a repo's config can send the key elsewhere), so the workspace root's
  // AGENTS.md and skills folder are named here instead. `skill.use` matches skill ids only, so it
  // cannot tell a member's skill from a repo's. A repo cloned into a subfolder supplies neither;
  // one unpacked at the root reaches the prompt only, as a nested AGENTS.md already can.
  const instructions =
    "instructions" in cfg && Array.isArray(cfg.instructions)
      ? cfg.instructions
      : [];
  return {
    ...cfg,
    instructions: [...instructions, `${WORKSPACE_DIR}/AGENTS.md`],
    skills: [
      `${WORKSPACE_DIR}/.opencode/skills`,
      ...(input.toolsEnabled ? [IMAGE_SKILLS_DIR] : []),
      ...(input.orgSkillsDir ? [input.orgSkillsDir] : []),
    ],
    share: "disabled",
    // Separate actions, so order does not matter; the org's tool denies follow.
    policies: [
      ...WORKSPACE_POLICIES,
      ...(input.appPages ? [allowOpenworkPlugin("mcp-readiness")] : []),
      ...("policies" in cfg && Array.isArray(cfg.policies) ? cfg.policies : []),
    ],
    ...(input.toolsEnabled &&
      websearchConfig({
        dir: WEBSEARCH_DIR,
        mcpUrl,
        token: { file: `${OPENCODE_DIR}/${MCP_TOKEN_FILE}` },
      })),
  };
}
