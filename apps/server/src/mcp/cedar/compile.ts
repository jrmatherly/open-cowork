import { createHash } from "node:crypto";
import { PAGE_INDEX_URI } from "../helper-rpc.js";
import {
  ABSENT_SKILL_URI,
  CANARY_CLIENT_ID,
  type MemberClientKind,
} from "../tokens.js";
import { CEDAR_ACTIONS } from "./actions.js";

export type Grant = {
  id: string;
  subjectType: "user" | "group" | "all";
  subject: string | null;
  backend: string;
  tool: string | null;
  effect: "permit" | "forbid";
  actions: ("call" | "read")[];
  conditions: {
    clientKind?: MemberClientKind;
    readOnlyOnly?: boolean;
  };
};

/** One MCP App page desktops and workspaces may read, vetted by the operator in MCP_APP_RESOURCES. */
export type McpAppResource = { backend: string; uri: string };

/**
 * The backends whose pages a desktop can open, sorted: the client refuses a connection id with a dot,
 * and the gateway sends `/mcp/agent/connections/tools…` to vMCP instead of to us.
 */
export const pageBackends = (
  appResources: readonly McpAppResource[] = [],
): string[] =>
  [...new Set(appResources.map((r) => r.backend))]
    .filter((b) => /^(?!tools)[A-Za-z0-9_-]{1,160}$/.test(b))
    .sort();

export class GrantError extends Error {
  override name = "GrantError";
  constructor(
    readonly grantId: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * vMCP's hidden backend for the composite tools; never grantable. vMCP keeps
 * the first backend by byte-sorted name for a listed resource URI, so the leading
 * `0-` keeps the helper's `skill://` catalog ahead of letter-first backends.
 * Templates go by their own text instead (`TEMPLATES` in helper-rpc.ts).
 */
export const HELPER_BACKEND_ID = "0-openwork-helper";

/** vMCP's composite tools, sorted. They have no Backend parent, so only their own permits cover them. */
export const COMPOSITE_TOOLS = [
  "execute_capability",
  "get_skill",
  "list_skills",
  "search_capabilities",
] as const;
// A whole-backend permit never covers these; each needs a grant by name (D83).
export const NAMED_ONLY_TOOLS: Readonly<Record<string, readonly string[]>> = {
  "member-tools": [
    "workspace_find_files",
    "workspace_list_files",
    "workspace_read_file",
    "workspace_shell",
    "workspace_write_file",
  ],
};
export const AUTOMATION_GUARDRAIL_ID = "automation-guardrail";
export const ARTIFACT_READ_ONLY_ID = "artifact-read-only";
/** D47: the scope that blocks a whole backend for an agent's turns and routines. */
export const BLOCK_BACKEND_SCOPE = "block-backend:";
// D47: a tool scope is the bare tool name, since Cedar can't build `"block:" + name`; no row scope can match, as each has a `:`.
const AGENT_BLOCK_TOOL = `@id("agent-block-tool") forbid(principal, action == Action::"${CEDAR_ACTIONS.call}", resource) when { principal has thv_scopes && resource has name && principal.thv_scopes.contains(resource.name) };`;
const agentBlockBackend = (b: string) =>
  `@id("agent-block-backend-${b}") forbid(principal, action == Action::"${CEDAR_ACTIONS.call}", resource in Backend::"${b}") when { principal has thv_scopes && principal.thv_scopes.contains("${BLOCK_BACKEND_SCOPE}${b}") };`;
export const ORG_SKILLS_READ_ID = "org-skills-read";
export const ORG_AGENTS_READ_ID = "org-agents-read";
export const SKILL_CANARY_ONLY_ID = "skill-canary-only";

const ANCHOR =
  '@id("default-deny-anchor") permit(principal, action, resource) when { false };';
const BOTH_ACTIONS = `action in [Action::"${CEDAR_ACTIONS.call}", Action::"${CEDAR_ACTIONS.read}"]`;
// The helper serves the org skills to every member and a private skill to its owner alone, checked on each read (D84), so every principal may ask.
const ORG_SKILLS_READ = `@id("${ORG_SKILLS_READ_ID}") permit(principal, action == Action::"${CEDAR_ACTIONS.readResource}", resource) when { resource has uri && resource.uri like "skill://*" };`;
// Exact, not a wildcard: the helper serves no other agent:// URI, so a wider permit would only open other backends' (D53).
const ORG_AGENTS_READ = `@id("${ORG_AGENTS_READ_ID}") permit(principal, action == Action::"${CEDAR_ACTIONS.readResource}", resource) when { resource has uri && resource.uri == "agent://index.json" };`;
// The canary principal has no user and no groups; it may read the skill and agent indexes and one URI no catalog lists, and nothing else.
export const SKILL_CANARY_ONLY = `@id("${SKILL_CANARY_ONLY_ID}") forbid(principal, action, resource) when { principal has thv_client_id && principal.thv_client_id == "${CANARY_CLIENT_ID}" } unless { action == Action::"${CEDAR_ACTIONS.readResource}" && resource has uri && (resource.uri == "skill://index.json" || resource.uri == "${ABSENT_SKILL_URI}" || resource.uri == "agent://index.json") };`;
// The forbid of the last release, live until the first publish after the upgrade. Remove it in the first release after that publish.
export const SKILL_CANARY_ONLY_PREVIOUS =
  '@id("skill-canary-only") forbid(principal, action, resource) when { principal has thv_client_id && principal.thv_client_id == "open-cowork-canary" } unless { action == Action::"read_resource" && resource has uri && (resource.uri == "skill://index.json" || resource.uri == "skill://open-cowork-canary-absent") };';
const IS_AUTOMATION =
  'principal has thv_client_id && principal.thv_client_id like "automation:*"';
const IS_ARTIFACT = 'principal.thv_client_id like "artifact:*"';
const READ_ONLY = "resource has readOnlyHint && resource.readOnlyHint == true";
// A live artifact runs with nobody there to ask, so it only reads, and never through a composite (D106).
export const ARTIFACT_READ_ONLY = `@id("${ARTIFACT_READ_ONLY_ID}") forbid(principal, action == Action::"${CEDAR_ACTIONS.call}", resource) when { principal has thv_client_id && ${IS_ARTIFACT} } unless { resource in MCP::"tools" && ${READ_ONLY} && !(resource in [${COMPOSITE_TOOLS.map((t) => `Tool::"${t}"`).join(", ")}]) };`;
const IS_APP_HOST =
  'principal has thv_client_id && principal.thv_client_id like "app-host:*"';
// The backend too, so no other one can serve a desktop its own list of servers. Only the patched vMCP names it.
const PAGE_INDEX = `resource in Backend::"${HELPER_BACKEND_ID}" && resource has uri && resource.uri == "${PAGE_INDEX_URI}"`;
const PAGE_INDEX_READ = `@id("page-index-read") permit(principal, action == Action::"${CEDAR_ACTIONS.readResource}", resource) when { ${IS_APP_HOST} && ${PAGE_INDEX} };`;
// It outlives a desktop token by weeks, so a stolen one must open nothing through vMCP (D108).
export const APP_HOST_ONLY = `@id("app-host-only") forbid(principal, action, resource) when { ${IS_APP_HOST} } unless { action == Action::"${CEDAR_ACTIONS.readResource}" && ${PAGE_INDEX} };`;
export const NAME = /^[A-Za-z0-9_.-]+$/;

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it rejects.
const CONTROL = /[\u0000-\u001f\u007f]/;

function literal(grantId: string, s: string): string {
  if (CONTROL.test(s)) {
    throw new GrantError(grantId, "control characters are not allowed");
  }
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function name(grantId: string, s: string, what: string): string {
  if (!NAME.test(s)) throw new GrantError(grantId, `invalid ${what}`);
  return s;
}

const IS_DESKTOP = 'principal.thv_client_id == "openwork-desktop"';
const CLIENT_CONDITION: Record<MemberClientKind, string> = {
  // An artifact reads what its viewer's desktop may, so a desktop grant or block holds for both (D106).
  desktop: `(${IS_DESKTOP} || ${IS_ARTIFACT})`,
  cli: 'principal.thv_client_id == "opencode-cli"',
  workspace: 'principal.thv_client_id like "workspace:*"',
  automation: 'principal.thv_client_id like "automation:*"',
};

/** The resource a grant names: the backend's tools, or one advertised tool. */
function resourceUid(grant: Grant): string {
  const backend = name(grant.id, grant.backend, "backend");
  if (grant.tool === null) return `Backend::"${backend}"`;
  return `Tool::"${backend}_${name(grant.id, grant.tool, "tool")}"`;
}

const resourceTerm = (uid: string) =>
  uid.startsWith("Backend::") ? `resource in ${uid}` : `resource == ${uid}`;

const isAllowListEntry = (grant: Grant) =>
  grant.effect === "permit" && grant.conditions.clientKind === "automation";

function checkAllowListEntry(grant: Grant): void {
  if (
    grant.subjectType !== "all" ||
    grant.subject !== null ||
    grant.actions.length !== 1 ||
    grant.actions[0] !== "call"
  ) {
    throw new GrantError(
      grant.id,
      'an automation allow-list entry has subjectType "all" and actions ["call"]',
    );
  }
}

function actionClause(grant: Grant): string {
  const actions = (["call", "read"] as const).filter((a) =>
    grant.actions.includes(a),
  );
  if (actions.length === 0) throw new GrantError(grant.id, "no actions");
  if (actions.length === 2) return BOTH_ACTIONS;
  return `action == Action::"${CEDAR_ACTIONS[actions[0] as "call" | "read"]}"`;
}

function grantPolicy(grant: Grant, allowList: string[]): string {
  const { conditions } = grant;
  if (
    conditions.readOnlyOnly === true &&
    (grant.effect !== "forbid" ||
      conditions.clientKind !== "automation" ||
      grant.actions.length !== 1 ||
      grant.actions[0] !== "call")
  ) {
    throw new GrantError(
      grant.id,
      'readOnlyOnly needs a forbid on clientKind "automation" with actions ["call"]',
    );
  }
  let principal = "principal";
  const when: string[] = [];
  if (grant.subjectType === "group") {
    principal = `principal in THVGroup::${literal(grant.id, grant.subject ?? "")}`;
  } else if (grant.subjectType === "user") {
    when.push(
      `principal has claim_sub && principal.claim_sub == ${literal(grant.id, grant.subject ?? "")}`,
    );
  }
  if (conditions.clientKind !== undefined) {
    when.push(
      `principal has thv_client_id && ${CLIENT_CONDITION[conditions.clientKind]}`,
    );
  }
  if (conditions.readOnlyOnly === true) {
    when.push(`!(${READ_ONLY})`);
    if (allowList.length > 0) {
      when.push(`!(resource in [${allowList.join(", ")}])`);
    }
  }
  const namedOnly = NAMED_ONLY_TOOLS[grant.backend];
  if (grant.effect === "permit" && grant.tool === null && namedOnly) {
    when.push(
      `!(resource in [${namedOnly.map((t) => `Tool::"${grant.backend}_${t}"`).join(", ")}])`,
    );
  }
  const head = `@id(${literal(grant.id, `grant-${grant.id}`)}) ${grant.effect}(${principal}, ${actionClause(grant)}, ${resourceTerm(resourceUid(grant))})`;
  return when.length === 0
    ? `${head};`
    : `${head} when { ${when.join(" && ")} };`;
}

// Only the patched vMCP (images/vmcp) gives a resource its Backend parent, so a stock one denies every app page.
function appUiRead(
  backend: string,
  appResources: readonly McpAppResource[],
): string {
  const uris = appResources
    .filter((r) => r.backend === backend)
    .map((r) => r.uri);
  const any = [...new Set(uris)]
    .sort()
    .map((uri) => `resource.uri == ${literal(backend, uri)}`)
    .join(" || ");
  return `@id("app-ui-read-${backend}") permit(principal, action == Action::"${CEDAR_ACTIONS.readResource}", resource in Backend::"${backend}") when { principal has thv_client_id && (${IS_DESKTOP} || ${CLIENT_CONDITION.workspace}) && resource has uri && (${any}) };`;
}

/**
 * `mcp_grants` → Cedar, one statement per entry: the default-deny anchor, the
 * composite permits, the org skills and org agents read permits, one app page
 * read permit per backend in both `appResources` and `backends`, the page index
 * permit and the page credential forbid while a desktop can open a page (D108), the skill
 * canary forbid, the automation guardrail (P8 R14), the artifact read-only
 * forbid (D106), the agent tool block forbid and one block forbid per name in
 * `backends` (D47), then the grants by id.
 * Automation allow-list entries compile into no permit of their own; they only
 * exempt tools from the guardrail and from `readOnlyOnly` forbids.
 */
export function compilePolicy(
  grants: Grant[],
  backends: string[],
  appResources: readonly McpAppResource[] = [],
): {
  policies: string[];
  text: string;
  sha256: string;
} {
  const sorted = [...grants].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );
  const allowList = [
    ...new Set(
      sorted.filter(isAllowListEntry).map((grant) => {
        checkAllowListEntry(grant);
        return resourceUid(grant);
      }),
    ),
  ].sort();
  const exempt = [
    ...new Set([...allowList, ...COMPOSITE_TOOLS.map((t) => `Tool::"${t}"`)]),
  ].sort();
  const named = [...new Set(backends.filter((b) => NAME.test(b)))].sort();
  const policies = [
    ANCHOR,
    ...COMPOSITE_TOOLS.map(
      (t) =>
        `@id("composite-${t}") permit(principal, ${BOTH_ACTIONS}, resource == Tool::"${t}");`,
    ),
    ORG_SKILLS_READ,
    ORG_AGENTS_READ,
    ...named
      .filter((b) => appResources.some((r) => r.backend === b))
      .map((b) => appUiRead(b, appResources)),
    ...(pageBackends(appResources).length > 0
      ? [PAGE_INDEX_READ, APP_HOST_ONLY]
      : []),
    SKILL_CANARY_ONLY,
    `@id("${AUTOMATION_GUARDRAIL_ID}") forbid(principal, action == Action::"${CEDAR_ACTIONS.call}", resource in MCP::"tools") when { ${IS_AUTOMATION} } unless { (${READ_ONLY}) || ${exempt.map(resourceTerm).join(" || ")} };`,
    ARTIFACT_READ_ONLY,
    AGENT_BLOCK_TOOL,
    ...named.map(agentBlockBackend),
    ...sorted
      .filter((grant) => !isAllowListEntry(grant))
      .map((grant) => grantPolicy(grant, allowList)),
  ];
  const text = policies.join("\n");
  return {
    policies,
    text,
    sha256: createHash("sha256").update(text, "utf8").digest("hex"),
  };
}
