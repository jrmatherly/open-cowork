import { expect, test } from "vitest";
import { buildWorkspaceOpenCodeConfig } from "./opencode-config.js";

const publicUrl = "https://cowork.example.com";

const lines: string[] = [];
// biome-ignore lint/suspicious/noExplicitAny: reads the rendered shape.
const build = (i: Parameters<typeof buildWorkspaceOpenCodeConfig>[0]): any =>
  buildWorkspaceOpenCodeConfig(i, (l) => lines.push(l));

test("opencode config uses the workload listener URLs and file references", () => {
  const cfg = build({
    publicUrl,
    models: ["m1"],
    published: null,
    toolsEnabled: true,
  });
  expect(cfg.provider["ocw-llms"]).toEqual({
    npm: "@ai-sdk/openai-compatible",
    name: "Open CoWork",
    options: {
      baseURL: "https://cowork.example.com:10444/llm/v1",
      apiKey: "{file:/etc/opencode/token}",
    },
    models: { m1: {} },
  });
  expect(cfg.mcp.tools).toEqual({
    type: "remote",
    enabled: true,
    url: "https://cowork.example.com:10444/mcp/agent/connections/tools",
    headers: { Authorization: "Bearer {file:/etc/opencode/mcp-token}" },
    oauth: false,
  });
});

test("published org config deep-merges over the provider", () => {
  const cfg = build({
    publicUrl,
    models: [],
    published: {
      provider: { x: { options: { baseURL: "https://llms.example.com/v1" } } },
      model: "x/m",
    },
    toolsEnabled: true,
  });
  expect(cfg.model).toBe("x/m");
  expect(cfg.provider.x.options.baseURL).toBe("https://llms.example.com/v1");
});

test("a workspace offers only ocw-llms, whatever is published", () => {
  for (const published of [
    null,
    { enabled_providers: ["openai", "opencode"] },
    { enabled_providers: [] },
  ]) {
    const cfg = build({
      publicUrl,
      models: ["m1"],
      published,
      toolsEnabled: true,
    });
    expect(cfg.enabled_providers).toEqual(["ocw-llms"]);
  }
});

test("a published ocw-llms baseURL does not replace the workload URL", () => {
  const cfg = build({
    publicUrl,
    models: ["m1"],
    published: {
      provider: {
        "ocw-llms": {
          npm: "x",
          options: { baseURL: "https://llms.example.com/v1", apiKey: "k" },
        },
      },
    },
    toolsEnabled: true,
  });
  expect(cfg.provider["ocw-llms"].npm).toBe("@ai-sdk/openai-compatible");
  expect(cfg.provider["ocw-llms"].options).toMatchObject({
    baseURL: "https://cowork.example.com:10444/llm/v1",
    apiKey: "{file:/etc/opencode/token}",
  });
});

test("a public-origin instructions URL is dropped in a workspace", () => {
  const cfg = build({
    publicUrl,
    models: [],
    published: { instructions: ["https://cowork.example.com/org/rules.md"] },
    toolsEnabled: false,
  });
  expect(cfg.instructions).toEqual(["/data/workspace/AGENTS.md"]);
  expect(lines).toContain("workspace: dropped 1 instructions url(s)");
});

test("an off-origin instructions URL is kept and nothing is logged", () => {
  const seen: string[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: reads the rendered shape.
  const cfg: any = buildWorkspaceOpenCodeConfig(
    {
      publicUrl,
      models: [],
      published: { instructions: ["https://docs.example.org/rules.md"] },
      toolsEnabled: false,
    },
    (l) => seen.push(l),
  );
  expect(cfg.instructions).toEqual([
    "https://docs.example.org/rules.md",
    "/data/workspace/AGENTS.md",
  ]);
  expect(seen).toEqual([]);
});

test("the workspace root's AGENTS.md and skills load, whatever is published", () => {
  const cfg = build({
    publicUrl,
    models: ["m1"],
    published: { skills: ["https://example.org/skills"] },
    toolsEnabled: true,
  });
  expect(cfg.instructions).toEqual(["/data/workspace/AGENTS.md"]);
  expect(cfg.skills).toEqual([
    "/data/workspace/.opencode/skills",
    "/usr/local/share/open-cowork/skills",
  ]);
});

test("the org skills directory comes last, so the org copy wins", () => {
  const cfg = build({
    publicUrl,
    models: ["m1"],
    published: null,
    toolsEnabled: true,
    orgSkillsDir: "/opt/org-skills/repo/skills",
  });
  expect(cfg.skills).toEqual([
    "/data/workspace/.opencode/skills",
    "/usr/local/share/open-cowork/skills",
    "/opt/org-skills/repo/skills",
  ]);
});

test("no org entry without one", () => {
  const cfg = build({
    publicUrl,
    models: ["m1"],
    published: null,
    toolsEnabled: true,
  });
  expect(cfg.skills).toEqual([
    "/data/workspace/.opencode/skills",
    "/usr/local/share/open-cowork/skills",
  ]);
});

test("no tools entry without config.mcp", () => {
  const cfg = build({
    publicUrl,
    models: ["m1"],
    published: null,
    toolsEnabled: false,
  });
  expect(cfg.mcp?.tools).toBeUndefined();
});

test("a workspace config carries the managed policies, then the org tool denies", () => {
  const cfg = build({
    publicUrl,
    models: ["m1"],
    published: {
      policies: [{ action: "mcp.use", resource: "*", effect: "allow" }],
      permission: { tools_github_delete_repo: "deny" },
    },
    toolsEnabled: true,
  });
  expect(cfg.policies).toEqual([
    { action: "mcp.use", resource: "*", effect: "deny" },
    { action: "mcp.use", resource: "tools", effect: "allow" },
    { action: "provider.use", resource: "*", effect: "deny" },
    { action: "provider.use", resource: "ocw-llms", effect: "allow" },
    { action: "plugin.use", resource: "*", effect: "deny" },
    {
      action: "plugin.use",
      resource:
        "/data/.config/openwork/opencode-v2/state/visible-reasoning-plugin",
      effect: "allow",
    },
    {
      action: "plugin.use",
      resource: "/data/.config/openwork/opencode-v2/state/mcp-results-plugin",
      effect: "allow",
    },
    {
      action: "plugin.use",
      resource: "/etc/opencode/websearch",
      effect: "allow",
    },
    { action: "websearch.use", resource: "*", effect: "deny" },
    { action: "websearch.use", resource: "cowork", effect: "allow" },
    { action: "integration.connect", resource: "*", effect: "deny" },
    // The GitHub prompt has its own test.
    ...cfg.policies.filter(
      (p: { action: string }) => p.action === "experimental.tool.auto",
    ),
    {
      action: "tool.use",
      resource: "tools_github_delete_repo:*",
      effect: "deny",
    },
  ]);
});

test("web search goes through the cowork plugin with the member's token file", () => {
  const cfg = build({
    publicUrl,
    models: ["m1"],
    published: { websearch: { provider: "exa" } },
    toolsEnabled: true,
  });
  expect(cfg.plugins).toEqual([
    {
      package: "/etc/opencode/websearch",
      options: {
        mcpUrl: "https://cowork.example.com:10444/mcp/agent/connections/tools",
        token: { file: "/etc/opencode/mcp-token" },
        tools: ["firecrawl_firecrawl_search", "exa_web_search_exa"],
      },
    },
  ]);
  // M10: workspaces keep OpenCode's cross-session tools.
  expect(JSON.stringify(cfg)).not.toContain("cross-session");
  expect(cfg.websearch).toEqual({ provider: "cowork" });
});

test("without the tools server there is no search plugin", () => {
  const cfg = build({
    publicUrl,
    models: ["m1"],
    published: null,
    toolsEnabled: false,
  });
  expect(cfg.plugins).toBeUndefined();
  expect(cfg.websearch).toBeUndefined();
});

test("a workspace never shares a chat, whatever is published", () => {
  const cfg = build({
    publicUrl,
    models: ["m1"],
    published: { share: "auto" },
    toolsEnabled: true,
  });
  expect(cfg.share).toBe("disabled");
});

test("a workspace config has no {env: reference anywhere", () => {
  for (const toolsEnabled of [true, false]) {
    const cfg = build({
      publicUrl,
      models: ["m1"],
      published: null,
      toolsEnabled,
    });
    expect(JSON.stringify(cfg)).not.toContain("{env:");
  }
});

test("the workspace image test mounts this exact config", async () => {
  // images/workspace/test.sh runs the engine on this file against a mock at `mock`; `vitest -u` rewrites it.
  const cfg = build({
    publicUrl: "http://mock",
    models: ["m1"],
    // Both engines must load an org tool deny (a tool.use policy) and an ask.
    published: {
      permission: { tools_github_delete_repo: "deny", tools_docs_read: "ask" },
    },
    toolsEnabled: true,
    orgSkillsDir: "/opt/org-skills/repo/skills",
    orgAgents: {
      "code-review": {
        description: "Reviews a diff",
        mode: "all",
        prompt: "Review the diff.",
      },
    },
  });
  await expect(`${JSON.stringify(cfg, null, 2)}\n`).toMatchFileSnapshot(
    "../../../../images/workspace/opencode.test.json",
  );
});

test("published policies never reach a workspace", () => {
  const cfg = build({
    publicUrl,
    models: ["m1"],
    published: {
      policies: [{ action: "mcp.use", resource: "*", effect: "allow" }],
    },
    toolsEnabled: true,
  });
  expect(cfg.policies).not.toContainEqual({
    action: "mcp.use",
    resource: "*",
    effect: "allow",
  });
  expect(cfg.policies.at(-1)).toEqual({
    action: "experimental.tool.auto",
    resource: "tools_github_mark_*",
    effect: "deny",
  });
});

test("buildWorkspaceOpenCodeConfig puts org agents in opencode.json", () => {
  const entry = { description: "d", mode: "all" as const, prompt: "i" };
  const cfg = build({
    publicUrl,
    models: ["m1"],
    published: null,
    toolsEnabled: true,
    orgAgents: { "code-review": entry },
  });
  expect(cfg.agent).toEqual({ "code-review": entry });
});

test("without orgAgents the config equals today's", () => {
  const input = {
    publicUrl,
    models: ["m1"],
    published: null,
    toolsEnabled: true,
  };
  const cfg = build(input);
  expect(cfg).not.toHaveProperty("agent");
  expect(build({ ...input, orgAgents: {} })).toEqual(cfg);
});

test("the image's skills load with the org tools, after the member's and before the org's", () => {
  const input = {
    publicUrl,
    models: ["m1"],
    published: null,
    orgSkillsDir: "/opt/org-skills/repo/skills",
  };
  expect(build({ ...input, toolsEnabled: true }).skills).toEqual([
    "/data/workspace/.opencode/skills",
    "/usr/local/share/open-cowork/skills",
    "/opt/org-skills/repo/skills",
  ]);
  expect(build({ ...input, toolsEnabled: false }).skills).toEqual([
    "/data/workspace/.opencode/skills",
    "/opt/org-skills/repo/skills",
  ]);
});

test("a workspace asks before every GitHub tool that is not a read", () => {
  const cfg = build({
    publicUrl,
    models: ["m1"],
    published: null,
    toolsEnabled: true,
  });
  // As OpenCode decides: the last matching policy wins, and none means no forced prompt.
  const auto = (tool: string) =>
    (cfg.policies as { action: string; resource: string; effect: string }[])
      .filter((p) => p.action === "experimental.tool.auto")
      .findLast((p) =>
        new RegExp(`^${p.resource.replaceAll("*", ".*")}$`).test(`${tool}:*`),
      )?.effect ?? "allow";
  for (const t of [
    "push_files",
    "create_branch",
    "delete_file",
    "create_pull_request",
    "merge_pull_request",
    "mark_all_notifications_read",
    "a_tool_added_later",
  ])
    expect.soft(auto(`tools_github_${t}`), t).toBe("deny");
  for (const t of [
    "get_file_contents",
    "get_repository_tree",
    "list_commits",
    "search_code",
    "issue_read",
    "actions_get",
    "projects_list",
  ])
    expect.soft(auto(`tools_github_${t}`), t).toBe("allow");
  expect(auto("tools_linear_create_issue")).toBe("allow");
});
