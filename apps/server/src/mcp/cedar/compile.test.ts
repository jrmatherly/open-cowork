import { readFileSync } from "node:fs";
import { isAuthorized } from "@cedar-policy/cedar-wasm/nodejs";
import { expect, test } from "vitest";
import { CANARY_CLIENT_ID } from "../tokens.js";
import { CEDAR_ACTIONS } from "./actions.js";
import {
  APP_HOST_ONLY,
  ARTIFACT_READ_ONLY_ID,
  AUTOMATION_GUARDRAIL_ID,
  COMPOSITE_TOOLS,
  compilePolicy,
  type Grant,
  GrantError,
  NAMED_ONLY_TOOLS,
  ORG_AGENTS_READ_ID,
  pageBackends,
  SKILL_CANARY_ONLY,
  SKILL_CANARY_ONLY_ID,
  SKILL_CANARY_ONLY_PREVIOUS,
} from "./compile.js";
import { evaluateTool } from "./evaluate.js";
import { validateCedar } from "./validate.js";

const g = (o: Partial<Grant> = {}): Grant => ({
  id: "g1",
  subjectType: "group",
  subject: "eng",
  backend: "context7",
  tool: null,
  effect: "permit",
  actions: ["call", "read"],
  conditions: {},
  ...o,
});

const SEED = [
  '@id("default-deny-anchor") permit(principal, action, resource) when { false };',
  '@id("composite-execute_capability") permit(principal, action in [Action::"call_tool", Action::"read_tool"], resource == Tool::"execute_capability");',
  '@id("composite-get_skill") permit(principal, action in [Action::"call_tool", Action::"read_tool"], resource == Tool::"get_skill");',
  '@id("composite-list_skills") permit(principal, action in [Action::"call_tool", Action::"read_tool"], resource == Tool::"list_skills");',
  '@id("composite-search_capabilities") permit(principal, action in [Action::"call_tool", Action::"read_tool"], resource == Tool::"search_capabilities");',
  '@id("org-skills-read") permit(principal, action == Action::"read_resource", resource) when { resource has uri && resource.uri like "skill://*" };',
  '@id("org-agents-read") permit(principal, action == Action::"read_resource", resource) when { resource has uri && resource.uri == "agent://index.json" };',
  '@id("skill-canary-only") forbid(principal, action, resource) when { principal has thv_client_id && principal.thv_client_id == "open-cowork-canary" } unless { action == Action::"read_resource" && resource has uri && (resource.uri == "skill://index.json" || resource.uri == "skill://open-cowork-canary-absent/SKILL.md" || resource.uri == "agent://index.json") };',
  '@id("automation-guardrail") forbid(principal, action == Action::"call_tool", resource in MCP::"tools") when { principal has thv_client_id && principal.thv_client_id like "automation:*" } unless { (resource has readOnlyHint && resource.readOnlyHint == true) || resource == Tool::"execute_capability" || resource == Tool::"get_skill" || resource == Tool::"list_skills" || resource == Tool::"search_capabilities" };',
  '@id("artifact-read-only") forbid(principal, action == Action::"call_tool", resource) when { principal has thv_client_id && principal.thv_client_id like "artifact:*" } unless { resource in MCP::"tools" && resource has readOnlyHint && resource.readOnlyHint == true && !(resource in [Tool::"execute_capability", Tool::"get_skill", Tool::"list_skills", Tool::"search_capabilities"]) };',
  '@id("agent-block-tool") forbid(principal, action == Action::"call_tool", resource) when { principal has thv_scopes && resource has name && principal.thv_scopes.contains(resource.name) };',
];

// The anchor, the composite permits, the skill and agent read permits and the canary forbid come first, then the guardrail, the artifact forbid, the agent block forbids, then the grants.
const GUARD = 4 + COMPOSITE_TOOLS.length;
const FIRST_GRANT = GUARD + 3;

/** Cedar's decision for a call to `tool` (parents MCP::"tools" and, unless null, Backend::"<backend>") by a client of `clientId`. */
function decide(
  policies: string,
  p: { clientId: string; groups?: string[]; sub?: string },
  r: { tool: string; backend: string | null; readOnlyHint?: boolean },
  action: "call_tool" | "read_tool" = "call_tool",
): "allow" | "deny" {
  const parents = [{ type: "MCP", id: "tools" }];
  if (r.backend !== null) parents.push({ type: "Backend", id: r.backend });
  const answer = isAuthorized({
    principal: { type: "Client", id: p.sub ?? "u1" },
    action: { type: "Action", id: action },
    resource: { type: "Tool", id: r.tool },
    context: {},
    policies: { staticPolicies: policies },
    entities: [
      {
        uid: { type: "Client", id: p.sub ?? "u1" },
        attrs: { thv_client_id: p.clientId, claim_sub: p.sub ?? "u1" },
        parents: (p.groups ?? []).map((id) => ({ type: "THVGroup", id })),
      },
      {
        uid: { type: "Tool", id: r.tool },
        attrs:
          r.readOnlyHint === undefined ? {} : { readOnlyHint: r.readOnlyHint },
        parents,
      },
    ],
  });
  if (answer.type !== "success") throw new Error(JSON.stringify(answer.errors));
  return answer.response.decision;
}

test("empty_grants_compile_to_anchor_composite_permits_guardrail_artifact_forbid_and_tool_block", () => {
  expect(compilePolicy([], []).policies).toEqual(SEED); // byte-equal to Task 3's Git seed
  expect(compilePolicy([], []).policies).toHaveLength(11);
  expect(CEDAR_ACTIONS).toEqual({
    call: "call_tool",
    read: "read_tool",
    readResource: "read_resource",
  });
  expect(COMPOSITE_TOOLS).toEqual([
    "execute_capability",
    "get_skill",
    "list_skills",
    "search_capabilities",
  ]);
  expect(AUTOMATION_GUARDRAIL_ID).toBe("automation-guardrail");
  expect(ARTIFACT_READ_ONLY_ID).toBe("artifact-read-only");
  expect(SKILL_CANARY_ONLY_ID).toBe("skill-canary-only");
});

test("composite_helper_permits_always_present", () => {
  const forbidAll = ["desktop", "cli", "workspace", "automation"].map((k, i) =>
    g({
      id: `f${i}`,
      subjectType: "all",
      subject: null,
      effect: "forbid",
      actions: ["call"],
      conditions: { clientKind: k as Grant["conditions"]["clientKind"] },
    }),
  );
  const { policies } = compilePolicy([g(), ...forbidAll], []);
  expect(policies.slice(0, 5)).toEqual(SEED.slice(0, 5));
  expect(
    policies
      .filter((p) => p.startsWith('@id("composite-'))
      .map((p) => /@id\("([^"]+)"\)/.exec(p)?.[1]),
  ).toEqual([
    "composite-execute_capability",
    "composite-get_skill",
    "composite-list_skills",
    "composite-search_capabilities",
  ]);
  for (const name of COMPOSITE_TOOLS) {
    expect(
      policies.filter((p) => p.includes(`composite-${name}`)),
    ).toHaveLength(1);
  }
});

test("org_skills_read_permit_always_present", async () => {
  expect(CEDAR_ACTIONS.readResource).toBe("read_resource");
  const empty = compilePolicy([], []);
  expect(empty.policies[1 + COMPOSITE_TOOLS.length]).toBe(
    '@id("org-skills-read") permit(principal, action == Action::"read_resource", resource) when { resource has uri && resource.uri like "skill://*" };',
  );
  expect((await validateCedar(empty.text)).ok).toBe(true);
  expect(
    compilePolicy([g()], []).policies.filter((p) =>
      p.startsWith('@id("org-skills-read")'),
    ),
  ).toHaveLength(1);
});

test("org_agents_read_permit_always_present", async () => {
  const { policies, text } = compilePolicy([], []);
  const skills = policies.findIndex((p) =>
    p.startsWith('@id("org-skills-read")'),
  );
  expect(policies[skills + 1]).toBe(
    '@id("org-agents-read") permit(principal, action == Action::"read_resource", resource) when { resource has uri && resource.uri == "agent://index.json" };',
  );
  expect(ORG_AGENTS_READ_ID).toBe("org-agents-read");
  expect((await validateCedar(text)).ok).toBe(true);
});

test("canary_forbid_allows_the_agent_index", () => {
  expect(SKILL_CANARY_ONLY).toBe(
    '@id("skill-canary-only") forbid(principal, action, resource) when { principal has thv_client_id && principal.thv_client_id == "open-cowork-canary" } unless { action == Action::"read_resource" && resource has uri && (resource.uri == "skill://index.json" || resource.uri == "skill://open-cowork-canary-absent/SKILL.md" || resource.uri == "agent://index.json") };',
  );
});

test("previous_canary_forbid_is_the_released_text", () => {
  expect(SKILL_CANARY_ONLY_PREVIOUS).toBe(
    '@id("skill-canary-only") forbid(principal, action, resource) when { principal has thv_client_id && principal.thv_client_id == "open-cowork-canary" } unless { action == Action::"read_resource" && resource has uri && (resource.uri == "skill://index.json" || resource.uri == "skill://open-cowork-canary-absent") };',
  );
});

/** Asks `text` with ToolHive's entities for a resource read or a tool call, as dry-run.ts mirrors them. */
const asker =
  (text: string) =>
  (
    who: { sub: string; clientId: string; groups?: string[] },
    action: "read_resource" | "call_tool" | "read_tool",
    id: string,
    backend?: string,
  ) => {
    const mcp = [{ type: "MCP", id: "tools" }];
    const resource =
      action === "read_resource"
        ? { type: "Resource", id }
        : { type: "Tool", id };
    const answer = isAuthorized({
      principal: { type: "Client", id: who.sub },
      action: { type: "Action", id: action },
      resource,
      context: {},
      policies: { staticPolicies: text },
      entities: [
        {
          uid: { type: "Client", id: who.sub },
          attrs: { thv_client_id: who.clientId, claim_sub: who.sub },
          parents: (who.groups ?? []).map((g) => ({ type: "THVGroup", id: g })),
        },
        {
          uid: resource,
          attrs: action === "read_resource" ? { uri: id } : {},
          parents: backend ? [...mcp, { type: "Backend", id: backend }] : mcp,
        },
      ],
    });
    if (answer.type !== "success")
      throw new Error(JSON.stringify(answer.errors));
    return answer.response.decision;
  };

test("canary_principal_may_only_read_the_indexes", () => {
  const grants = [
    g({ id: "all", subjectType: "all", subject: null, backend: "github" }),
    g({ id: "eng", subject: "eng", backend: "linear" }),
  ];
  const { text, policies } = compilePolicy(grants, []);
  expect(
    policies.filter((p) => p.startsWith(`@id("${SKILL_CANARY_ONLY_ID}")`)),
  ).toHaveLength(1);
  const ask = asker(text);
  const canary = { sub: "open-cowork-canary", clientId: "open-cowork-canary" };
  expect(ask(canary, "read_resource", "skill://index.json")).toBe("allow");
  expect(
    ask(canary, "read_resource", "skill://open-cowork-canary-absent/SKILL.md"),
  ).toBe("allow");
  expect(ask(canary, "read_resource", "agent://index.json")).toBe("allow");
  expect(ask(canary, "read_resource", "agent://stub/other.json")).toBe("deny");
  expect(ask(canary, "read_resource", "skill://x/SKILL.md")).toBe("deny");
  expect(ask(canary, "read_resource", "stub://probe.txt")).toBe("deny");
  for (const t of COMPOSITE_TOOLS)
    expect(ask(canary, "call_tool", t)).toBe("deny");
  expect(ask(canary, "call_tool", "github_x", "github")).toBe("deny");
  // Members are untouched by it.
  const member = { sub: "u1", clientId: "openwork-desktop", groups: ["eng"] };
  expect(ask(member, "read_resource", "skill://x/SKILL.md")).toBe("allow");
  expect(ask(member, "read_resource", "agent://index.json")).toBe("allow");
  expect(ask(member, "read_resource", "agent://stub/other.json")).toBe("deny");
  expect(ask(member, "call_tool", "get_skill")).toBe("allow");
  expect(ask(member, "call_tool", "github_x", "github")).toBe("allow");
  expect(ask(member, "call_tool", "linear_x", "linear")).toBe("allow");
});

const APP_VIEW = { backend: "apps-stub", uri: "ui://apps-stub/view.html" };

test("app_ui_read_absent_by_default", () => {
  const { text } = compilePolicy([g()], ["github"]);
  expect(compilePolicy([g()], ["github"], []).text).toBe(text);
  expect(text).not.toContain("app-ui-read");
});

test("without_a_page_for_desktops_the_policy_says_nothing_of_page_credentials", () => {
  for (const pages of [[], [{ backend: "a.b", uri: "ui://a/v.html" }]])
    expect(compilePolicy([g()], ["a.b"], pages).text).not.toContain("app-host");
});

test("a_backend_with_a_dot_or_named_tools_is_left_out", () => {
  const uri = "ui://x/v.html";
  const named = (...names: string[]) =>
    pageBackends(names.map((backend) => ({ backend, uri })));
  expect(
    named("notion", "a.b", "tools", "tools-x", "board", "notion", "my-tools"),
  ).toEqual(["board", "my-tools", "notion"]);
  expect(pageBackends(undefined)).toEqual([]);
});

test("the_forbid_stops_every_tool_and_read_but_the_index", async () => {
  const open = '@id("open") permit(principal, action, resource);';
  const compiled = compilePolicy(
    [
      g({ subjectType: "all", subject: null, backend: "apps-stub" }),
      g({ id: "g2", subjectType: "user", subject: "u1", backend: "github" }),
    ],
    ["apps-stub", "github"],
    [APP_VIEW],
  );
  expect(compiled.policies).toContain(APP_HOST_ONLY);
  expect((await validateCedar(compiled.text)).ok).toBe(true);
  const HELPER = "0-openwork-helper";
  const INDEX = "openwork://connect/mcp-servers/index.json";
  for (const text of [compiled.text, `${compiled.text}\n${open}`]) {
    const ask = asker(text);
    const page = { sub: "u1", clientId: "app-host:u1" };
    expect(ask(page, "read_resource", INDEX, HELPER)).toBe("allow");
    // A backend that serves the index itself, and stock vMCP, which names none.
    expect(ask(page, "read_resource", INDEX, "github")).toBe("deny");
    expect(ask(page, "read_resource", INDEX)).toBe("deny");
    for (const uri of [
      "skill://index.json",
      "agent://index.json",
      "skill://x/SKILL.md",
      `${INDEX}/x`,
    ])
      expect([uri, ask(page, "read_resource", uri, HELPER)]).toEqual([
        uri,
        "deny",
      ]);
    expect(ask(page, "read_resource", APP_VIEW.uri, "apps-stub")).toBe("deny");
    for (const action of ["call_tool", "read_tool"] as const) {
      for (const t of COMPOSITE_TOOLS)
        expect([t, ask(page, action, t)]).toEqual([t, "deny"]);
      expect(ask(page, action, "apps-stub_show", "apps-stub")).toBe("deny");
      expect(ask(page, action, "github_x", "github")).toBe("deny");
    }
  }
});

test("only_a_page_credential_reads_the_index", () => {
  const ask = asker(compilePolicy([], ["apps-stub"], [APP_VIEW]).text);
  for (const clientId of [
    "openwork-desktop",
    "workspace:u1",
    "opencode-cli",
    "automation:a1",
    "artifact:u1",
    CANARY_CLIENT_ID,
  ])
    expect([
      clientId,
      ask(
        { sub: "u1", clientId },
        "read_resource",
        "openwork://connect/mcp-servers/index.json",
        "0-openwork-helper",
      ),
    ]).toEqual([clientId, "deny"]);
});

test("app_ui_read_exact_text_for_synced_backends_only", () => {
  const { policies } = compilePolicy(
    [],
    ["apps-stub", "github"],
    [APP_VIEW, { backend: "gone", uri: "ui://gone/v.html" }],
  );
  const agents = policies.indexOf(SEED[6] as string);
  expect(policies.slice(agents + 1, agents + 5)).toEqual([
    '@id("app-ui-read-apps-stub") permit(principal, action == Action::"read_resource", resource in Backend::"apps-stub") when { principal has thv_client_id && (principal.thv_client_id == "openwork-desktop" || principal.thv_client_id like "workspace:*") && resource has uri && (resource.uri == "ui://apps-stub/view.html") };',
    '@id("page-index-read") permit(principal, action == Action::"read_resource", resource) when { principal has thv_client_id && principal.thv_client_id like "app-host:*" && resource in Backend::"0-openwork-helper" && resource has uri && resource.uri == "openwork://connect/mcp-servers/index.json" };',
    '@id("app-host-only") forbid(principal, action, resource) when { principal has thv_client_id && principal.thv_client_id like "app-host:*" } unless { action == Action::"read_resource" && resource in Backend::"0-openwork-helper" && resource has uri && resource.uri == "openwork://connect/mcp-servers/index.json" };',
    SKILL_CANARY_ONLY,
  ]);
  expect(
    policies.filter((p) => p.startsWith('@id("app-ui-read-')),
  ).toHaveLength(1);
});

test("app_ui_read_is_one_permit_per_backend_whatever_the_input_order", () => {
  const b = { backend: "apps-stub", uri: "ui://apps-stub/b.html" };
  const other = { backend: "a-board", uri: "ui://a-board/v.html" };
  const ids = ["apps-stub", "a-board"];
  const out = compilePolicy([], ids, [APP_VIEW, b, other, APP_VIEW]);
  const reads = out.policies.filter((p) => p.startsWith('@id("app-ui-read-'));
  expect(reads).toHaveLength(2);
  expect(reads[0]).toContain('@id("app-ui-read-a-board")');
  expect(reads[1]).toContain(
    '(resource.uri == "ui://apps-stub/b.html" || resource.uri == "ui://apps-stub/view.html")',
  );
  expect(compilePolicy([], ids, [other, b, APP_VIEW]).sha256).toBe(out.sha256);
});

test("app_ui_read_is_exact_and_for_desktops_and_workspaces_only", () => {
  const board = { backend: "a-board", uri: "ui://a-board/v.html" };
  const ask = asker(
    compilePolicy([], ["apps-stub", "a-board"], [APP_VIEW, board]).text,
  );
  const read = (clientId: string, uri: string, backend?: string) =>
    ask({ sub: "u1", clientId }, "read_resource", uri, backend);
  for (const client of ["openwork-desktop", "workspace:w1"]) {
    const reads = (uri: string, backend?: string) => read(client, uri, backend);
    expect(reads(APP_VIEW.uri, "apps-stub")).toBe("allow");
    expect(reads("ui://apps-stub/other.html", "apps-stub")).toBe("deny");
    expect(reads(`${APP_VIEW.uri}/x`, "apps-stub")).toBe("deny");
    // Another backend serving the vetted URI, vetted itself or not; and stock vMCP, which names no backend.
    for (const backend of ["0-decoy", "a-board", undefined])
      expect([backend, reads(APP_VIEW.uri, backend)]).toEqual([
        backend,
        "deny",
      ]);
  }
  for (const client of ["automation:a1", "opencode-cli", "artifact:u1"])
    expect([client, read(client, APP_VIEW.uri, "apps-stub")]).toEqual([
      client,
      "deny",
    ]);
});

test("automation_guardrail_always_emitted_and_covers_backend_with_no_grants", () => {
  const out = compilePolicy(
    [g({ backend: "a", subjectType: "all", subject: null })],
    [],
  );
  expect(out.policies[GUARD]).toBe(SEED[GUARD]);
  expect(
    out.policies.filter((p) => p.includes(`@id("${AUTOMATION_GUARDRAIL_ID}")`)),
  ).toHaveLength(1);
  // Backend "b" has no grants row; a permit-all stands in for a grant made after the last publish.
  const text = `${out.text}\n@id("t") permit(principal, action, resource in Backend::"b");`;
  expect(
    decide(
      text,
      { clientId: "automation:x" },
      { tool: "b_write", backend: "b" },
    ),
  ).toBe("deny");
  expect(
    decide(
      text,
      { clientId: "workspace:u" },
      { tool: "b_write", backend: "b" },
    ),
  ).toBe("allow");
  expect(
    decide(
      text,
      { clientId: "automation:x" },
      { tool: "b_read", backend: "b", readOnlyHint: true },
    ),
  ).toBe("allow");
  for (const name of COMPOSITE_TOOLS) {
    expect(
      decide(
        out.text,
        { clientId: "automation:x" },
        { tool: name, backend: null },
      ),
    ).toBe("allow");
  }
});

test("an_artifact_only_reads_and_only_what_its_viewers_desktop_may", () => {
  const all = (o: Partial<Grant>) =>
    g({ subjectType: "all", subject: null, backend: "mail", ...o });
  const { text } = compilePolicy(
    [
      all({ id: "mail" }),
      all({
        id: "send",
        tool: "send",
        actions: ["call"],
        conditions: { clientKind: "automation" },
      }),
      all({
        id: "files",
        backend: "files",
        conditions: { clientKind: "desktop" },
      }),
      all({ id: "hr", backend: "hr" }),
      all({
        id: "hr-block",
        backend: "hr",
        effect: "forbid",
        conditions: { clientKind: "desktop" },
      }),
      ...(["cli", "workspace"] as const).flatMap((clientKind) => [
        all({
          id: `only-${clientKind}`,
          backend: `only-${clientKind}`,
          conditions: { clientKind },
        }),
        all({
          id: `mail-${clientKind}`,
          effect: "forbid",
          conditions: { clientKind },
        }),
      ]),
    ],
    [],
  );
  const ask = (
    clientId: string,
    backend: string | null,
    tool: string,
    readOnlyHint?: boolean,
  ) =>
    decide(
      text,
      { clientId },
      {
        tool: backend === null ? tool : `${backend}_${tool}`,
        backend,
        readOnlyHint,
      },
    );
  const row = (clientId: string) => [
    ask(clientId, "mail", "search", true),
    ask(clientId, "mail", "send", false),
    ask(clientId, "mail", "unmarked"),
    ask(clientId, null, "execute_capability"),
    ask(clientId, "files", "read", true),
    ask(clientId, "hr", "read", true),
  ];
  expect(row("openwork-desktop")).toEqual([
    "allow",
    "allow",
    "allow",
    "allow",
    "allow",
    "deny",
  ]);
  expect(row("automation:a")).toEqual([
    "allow",
    "allow",
    "deny",
    "allow",
    "deny",
    "allow",
  ]);
  expect(row("artifact:u1")).toEqual([
    "allow",
    "deny",
    "deny",
    "deny",
    "allow",
    "deny",
  ]);
  for (const name of COMPOSITE_TOOLS)
    for (const hint of [undefined, false, true])
      expect([name, hint, ask("artifact:u1", null, name, hint)]).toEqual([
        name,
        hint,
        "deny",
      ]);
  for (const backend of ["only-cli", "only-workspace"])
    expect(ask("artifact:u1", backend, "read", true)).toBe("deny");
});

test("group_backend_grant", () => {
  const p = compilePolicy(
    [
      g({
        id: "g1",
        subjectType: "group",
        subject: "eng",
        backend: "context7",
        actions: ["call", "read"],
      }),
    ],
    [],
  ).policies[FIRST_GRANT];
  expect(p).toBe(
    '@id("grant-g1") permit(principal in THVGroup::"eng", action in [Action::"call_tool", Action::"read_tool"], resource in Backend::"context7");',
  );
});

test("user_tool_grant_uses_claim_sub_and_prefixed_tool", () => {
  const sub = "6f1c0000-0000-4000-8000-000000000001";
  const p = compilePolicy(
    [
      g({
        id: "u1",
        subjectType: "user",
        subject: sub,
        backend: "trommel",
        tool: "search_jobs",
      }),
    ],
    [],
  ).policies[FIRST_GRANT];
  expect(p).toBe(
    `@id("grant-u1") permit(principal, action in [Action::"call_tool", Action::"read_tool"], resource == Tool::"trommel_search_jobs") when { principal has claim_sub && principal.claim_sub == "${sub}" };`,
  );
});

test("automation_forbid_unless_read_only_or_allowlisted", () => {
  const p = compilePolicy(
    [
      g({
        id: "f1",
        effect: "forbid",
        subjectType: "all",
        subject: null,
        backend: "x",
        actions: ["call"],
        conditions: { clientKind: "automation", readOnlyOnly: true },
      }),
    ],
    [],
  ).policies[FIRST_GRANT];
  expect(p).toBe(
    '@id("grant-f1") forbid(principal, action == Action::"call_tool", resource in Backend::"x") when { principal has thv_client_id && principal.thv_client_id like "automation:*" && !(resource has readOnlyHint && resource.readOnlyHint == true) };',
  );
});

test("automation_permit_grant_tool_is_exempted", () => {
  // Fixture only; the real Trommel fix is upstream annotations (D18 decision 2026-12-08).
  const out = compilePolicy(
    [
      g({
        id: "f1",
        effect: "forbid",
        subjectType: "all",
        subject: null,
        backend: "x",
        actions: ["call"],
        conditions: { clientKind: "automation", readOnlyOnly: true },
      }),
      g({
        id: "a1",
        subjectType: "all",
        subject: null,
        backend: "github",
        tool: "create_pull_request",
        actions: ["call"],
        conditions: { clientKind: "automation" },
      }),
      g({
        id: "a2",
        subjectType: "all",
        subject: null,
        backend: "trommel",
        tool: null,
        actions: ["call"],
        conditions: { clientKind: "automation" },
      }),
    ],
    [],
  );
  expect(out.policies[GUARD]).toBe(
    '@id("automation-guardrail") forbid(principal, action == Action::"call_tool", resource in MCP::"tools") when { principal has thv_client_id && principal.thv_client_id like "automation:*" } unless { (resource has readOnlyHint && resource.readOnlyHint == true) || resource in Backend::"trommel" || resource == Tool::"execute_capability" || resource == Tool::"get_skill" || resource == Tool::"github_create_pull_request" || resource == Tool::"list_skills" || resource == Tool::"search_capabilities" };',
  );
  expect(out.policies[FIRST_GRANT]).toBe(
    '@id("grant-f1") forbid(principal, action == Action::"call_tool", resource in Backend::"x") when { principal has thv_client_id && principal.thv_client_id like "automation:*" && !(resource has readOnlyHint && resource.readOnlyHint == true) && !(resource in [Backend::"trommel", Tool::"github_create_pull_request"]) };',
  );
});

test("allowlist_entry_grants_nothing_by_itself", () => {
  const allow = [
    g({
      id: "a1",
      subjectType: "all",
      subject: null,
      backend: "github",
      tool: "create_pull_request",
      actions: ["call"],
      conditions: { clientKind: "automation" },
    }),
    g({
      id: "a2",
      subjectType: "all",
      subject: null,
      backend: "trommel",
      tool: null,
      actions: ["call"],
      conditions: { clientKind: "automation" },
    }),
  ];
  const out = compilePolicy(allow, []);
  expect(out.policies).toHaveLength(11);
  expect(out.policies.some((p) => p.includes("grant-"))).toBe(false);
  expect(
    decide(
      out.text,
      { clientId: "automation:x" },
      { tool: "github_create_pull_request", backend: "github" },
    ),
  ).toBe("deny");
  for (const bad of [
    { subjectType: "group" as const, subject: "eng" },
    { subjectType: "user" as const, subject: "u1" },
    { actions: ["call", "read"] as Grant["actions"] },
  ]) {
    expect(() => compilePolicy([{ ...allow[0], ...bad } as Grant], [])).toThrow(
      GrantError,
    );
  }
});

test("read_only_only_is_valid_only_on_automation_call_forbids", () => {
  for (const bad of [
    g({
      effect: "permit",
      actions: ["call"],
      conditions: { clientKind: "automation", readOnlyOnly: true },
    }),
    g({
      effect: "forbid",
      actions: ["call"],
      conditions: { clientKind: "desktop", readOnlyOnly: true },
    }),
    g({
      effect: "forbid",
      actions: ["call", "read"],
      conditions: { clientKind: "automation", readOnlyOnly: true },
    }),
  ]) {
    expect(() => compilePolicy([bad], [])).toThrow(GrantError);
  }
});

test("client_kind_conditions_compile", () => {
  // A permit for automations is an allow-list entry, so the automation case is a forbid.
  const p = (clientKind: Grant["conditions"]["clientKind"]) =>
    compilePolicy(
      [
        g({
          id: "c",
          effect: clientKind === "automation" ? "forbid" : "permit",
          conditions: { clientKind },
        }),
      ],
      [],
    ).policies[FIRST_GRANT];
  expect(p("desktop")).toContain(
    'when { principal has thv_client_id && (principal.thv_client_id == "openwork-desktop" || principal.thv_client_id like "artifact:*") }',
  );
  expect(p("cli")).toContain('principal.thv_client_id == "opencode-cli"');
  expect(p("workspace")).toContain(
    'principal.thv_client_id like "workspace:*"',
  );
  expect(p("automation")).toContain(
    'principal.thv_client_id like "automation:*"',
  );
});

test("compile_escapes_quotes_and_rejects_newlines", async () => {
  const out = compilePolicy(
    [g({ subjectType: "group", subject: 'Domain "Admins"\\x' })],
    [],
  );
  expect((await validateCedar(out.text)).ok).toBe(true);
  expect(out.policies).toHaveLength(12); // anchor, four composite permits, the skill read permit, the agent read permit, the canary forbid, the guardrail, the artifact forbid, the tool block forbid, the grant
  expect(out.policies[FIRST_GRANT]).toContain(
    'THVGroup::"Domain \\"Admins\\"\\\\x"',
  );
  expect(() => compilePolicy([g({ subject: "a\nb" })], [])).toThrow(GrantError);
  expect(() =>
    compilePolicy(
      [g({ backend: 'x"; permit(principal, action, resource);' })],
      [],
    ),
  ).toThrow(GrantError);
  expect(() => compilePolicy([g({ tool: "a b" })], [])).toThrow(GrantError);
  try {
    compilePolicy([g({ id: "bad", subject: "a\tb" })], []);
  } catch (e) {
    expect((e as GrantError).grantId).toBe("bad");
  }
});

test("output_is_sorted_by_grant_id_and_sha_is_stable", () => {
  const a = compilePolicy([g({ id: "b" }), g({ id: "a", subject: "ops" })], []);
  const b = compilePolicy([g({ id: "a", subject: "ops" }), g({ id: "b" })], []);
  expect(a.policies[FIRST_GRANT]).toContain('@id("grant-a")');
  expect(a.policies[FIRST_GRANT + 1]).toContain('@id("grant-b")');
  expect(a.sha256).toBe(b.sha256);
  expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(a.text).toBe(a.policies.join("\n"));
  expect(compilePolicy([g({ id: "a" })], []).sha256).not.toBe(a.sha256);
});

test("every_compiled_fixture_passes_validateCedar", async () => {
  const fixtures: Grant[][] = [
    [],
    [g()],
    [g({ backend: "member-tools" })],
    [
      g({
        subjectType: "user",
        subject: "u",
        backend: "member-tools",
        tool: "workspace_read_file",
      }),
    ],
    [g({ subjectType: "user", subject: "u", tool: "t", actions: ["read"] })],
    [
      g({
        effect: "forbid",
        subjectType: "all",
        subject: null,
        actions: ["call"],
        conditions: { clientKind: "cli" },
      }),
    ],
    [
      g({
        id: "f",
        effect: "forbid",
        subjectType: "all",
        subject: null,
        backend: "x",
        actions: ["call"],
        conditions: { clientKind: "automation", readOnlyOnly: true },
      }),
      g({
        id: "a",
        subjectType: "all",
        subject: null,
        backend: "y",
        tool: "z",
        actions: ["call"],
        conditions: { clientKind: "automation" },
      }),
    ],
  ];
  for (const f of fixtures) {
    const r = await validateCedar(
      compilePolicy(f, ["apps-stub"], [APP_VIEW]).text,
    );
    expect(r).toEqual({ ok: true });
  }
});

test("validateCedar_reports_parse_errors", async () => {
  const r = await validateCedar(
    'permit(principal, action, resource) when { principal.x == "unterminated };',
  );
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.errors.length).toBeGreaterThan(0);
});

test("smoke_manifest_seed_equals_the_empty_policy", () => {
  const manifest = readFileSync(
    new URL("../../../test/toolhive-smoke/manifests.yaml", import.meta.url),
    "utf8",
  );
  for (const p of compilePolicy([], []).policies) {
    expect(manifest).toContain(`- '${p}'`);
  }
});

const BLOCK_TOOL = SEED[GUARD + 2];
const blockBackend = (b: string) =>
  `@id("agent-block-backend-${b}") forbid(principal, action == Action::"call_tool", resource in Backend::"${b}") when { principal has thv_scopes && principal.thv_scopes.contains("block-backend:${b}") };`;

test("agent_block_forbids_follow_the_artifact_forbid_one_per_backend", async () => {
  const out = compilePolicy([g()], ["github", "context7", "github"]);
  expect(out.policies.slice(GUARD + 2)).toEqual([
    BLOCK_TOOL,
    blockBackend("context7"),
    blockBackend("github"),
    '@id("grant-g1") permit(principal in THVGroup::"eng", action in [Action::"call_tool", Action::"read_tool"], resource in Backend::"context7");',
  ]);
  expect(await validateCedar(out.text)).toEqual({ ok: true });
  // A backend id that fails the grant name rule could break out of the string literal.
  expect(compilePolicy([], ['x"']).policies).toEqual(SEED);
});

/** ToolHive v0.79.1's entities for a call: `Tool` id and `name` are both `<backend>_<tool>`, `thv_scopes` is a Set. */
function callWithScopes(
  policies: string,
  scopes: string[],
  backend: string,
  tool: string,
): "allow" | "deny" {
  const name = `${backend}_${tool}`;
  const answer = isAuthorized({
    principal: { type: "Client", id: "u1" },
    action: { type: "Action", id: "call_tool" },
    resource: { type: "Tool", id: name },
    context: {},
    policies: { staticPolicies: policies },
    entities: [
      {
        uid: { type: "Client", id: "u1" },
        attrs: {
          claim_sub: "u1",
          thv_client_id: "automation:a1",
          thv_scopes: scopes,
        },
        parents: [],
      },
      {
        uid: { type: "Tool", id: name },
        attrs: { name, readOnlyHint: true },
        parents: [
          { type: "MCP", id: "tools" },
          { type: "Backend", id: backend },
        ],
      },
    ],
  });
  if (answer.type !== "success") throw new Error(JSON.stringify(answer.errors));
  return answer.response.decision;
}

const everyone = ["context7", "github"].map((backend) =>
  g({ id: backend, subjectType: "all", subject: null, backend }),
);
const ROW = ["mcp:read", "mcp:write"];

test("cedar_blocks_tool_with_scope", () => {
  const { text } = compilePolicy(everyone, ["context7", "github"]);
  const blocked = [...ROW, "context7_query-docs"];
  expect(callWithScopes(text, blocked, "context7", "query-docs")).toBe("deny");
  expect(callWithScopes(text, ROW, "context7", "query-docs")).toBe("allow");
  expect(callWithScopes(text, blocked, "context7", "resolve-library-id")).toBe(
    "allow",
  );
  expect(callWithScopes(text, blocked, "github", "query-docs")).toBe("allow");
});

test("row_scopes_never_block_a_tool", () => {
  const { text } = compilePolicy(everyone, ["context7", "github"]);
  for (const [b, t] of [
    ["context7", "query-docs"],
    ["github", "search_code"],
  ] as const)
    expect(callWithScopes(text, ROW, b, t)).toBe("allow");
});

test("cedar_blocks_backend_with_scope", () => {
  const { text } = compilePolicy(everyone, ["context7", "github"]);
  const blocked = [...ROW, "block-backend:github"];
  expect(callWithScopes(text, blocked, "github", "search_code")).toBe("deny");
  expect(callWithScopes(text, blocked, "github", "get_me")).toBe("deny");
  expect(callWithScopes(text, blocked, "context7", "query-docs")).toBe("allow");
  expect(callWithScopes(text, ROW, "github", "search_code")).toBe("allow");
  // A backend synced after the publish has no forbid yet (B8).
  const old = compilePolicy(everyone, ["context7"]).text;
  expect(callWithScopes(old, blocked, "github", "search_code")).toBe("allow");
});

// D83: a whole-backend permit on member-tools never covers a pod tool.
const POD_TOOLS = [
  "workspace_find_files",
  "workspace_list_files",
  "workspace_read_file",
  "workspace_shell",
  "workspace_write_file",
];
const MEMBER = {
  sub: "u1",
  email: "",
  name: "",
  clientId: "c",
  scopes: [],
  groups: ["eng"],
};
const onMemberTools = (
  text: string,
  tool: string,
  op: "call" | "read" = "call",
) =>
  evaluateTool(
    text,
    MEMBER,
    { backend: "member-tools", tool },
    op === "call" ? CEDAR_ACTIONS.call : CEDAR_ACTIONS.read,
    {},
    op,
  );
const EXCLUDED =
  "!(resource in [" +
  POD_TOOLS.map((t) => `Tool::"member-tools_${t}"`).join(", ") +
  "])";

test("a_member_tools_backend_permit_excludes_the_named_only_tools", () => {
  const { policies } = compilePolicy([g({ backend: "member-tools" })], []);
  expect(policies).toContain(
    `@id("grant-g1") permit(principal in THVGroup::"eng", action in [Action::"call_tool", Action::"read_tool"], resource in Backend::"member-tools") when { ${EXCLUDED} };`,
  );
  const withKind = compilePolicy(
    [g({ backend: "member-tools", conditions: { clientKind: "desktop" } })],
    [],
  ).policies.find((p) => p.startsWith('@id("grant-g1")'));
  expect(withKind).toMatch(
    /when \{ principal has thv_client_id && .+ && !\(resource in \[/,
  );
});

test("a_backend_permit_never_covers_a_pod_tool", () => {
  const { text } = compilePolicy([g({ backend: "member-tools" })], []);
  for (const op of ["call", "read"] as const) {
    expect(onMemberTools(text, "notify", op).allowed).toBe(true);
    for (const t of POD_TOOLS) {
      const a = onMemberTools(text, t, op);
      expect(a.allowed, `${t} ${op}`).toBe(false);
      expect(a.forbidden, `${t} ${op}`).toBe(false);
    }
  }
});

test("a_per_tool_permit_covers_exactly_its_tool", () => {
  const perTool = g({
    id: "p",
    subjectType: "user",
    subject: "u1",
    backend: "member-tools",
    tool: "workspace_read_file",
  });
  const alone = compilePolicy([perTool], []).text;
  expect(onMemberTools(alone, "workspace_read_file").allowed).toBe(true);
  expect(onMemberTools(alone, "workspace_shell").allowed).toBe(false);
  const both = compilePolicy(
    [perTool, g({ backend: "member-tools" })],
    [],
  ).text;
  for (const t of POD_TOOLS)
    expect(onMemberTools(both, t).allowed, t).toBe(t === "workspace_read_file");
  expect(onMemberTools(both, "notify").allowed).toBe(true);
});

test("a_backend_forbid_still_covers_the_pod_tools", () => {
  const { text } = compilePolicy(
    [
      g({
        id: "p",
        subjectType: "user",
        subject: "u1",
        backend: "member-tools",
        tool: "workspace_shell",
      }),
      g({ id: "f", backend: "member-tools", effect: "forbid" }),
    ],
    [],
  );
  const a = onMemberTools(text, "workspace_shell");
  expect(a.allowed).toBe(false);
  expect(a.forbidden).toBe(true);
});

test("other_backends_and_policies_without_the_grant_are_unchanged", () => {
  const gh = compilePolicy([g({ backend: "github" })], []).policies.find((p) =>
    p.startsWith('@id("grant-g1")'),
  );
  expect(gh).not.toContain("!(resource in");
  expect(compilePolicy([], ["member-tools"]).sha256).toBe(
    "8843495755538ca6593571e071690b2e4182ee4c5cb75733e64648ad835e4041",
  );
  expect(NAMED_ONLY_TOOLS["member-tools"]).toEqual(POD_TOOLS);
});
