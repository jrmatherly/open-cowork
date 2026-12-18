import { expect, test } from "vitest";
import { renderRemoteConfig } from "./render.js";

const baseURL = "https://cowork.test/llm/v1";
const apiKey = "{env:TOKEN}";
const tools = {
  url: "https://cowork.test/mcp/agent/connections/tools",
  token: "ocw_m_x",
};

test("published values never override the server-owned keys", () => {
  // biome-ignore lint/suspicious/noExplicitAny: reads the rendered shape.
  const cfg: any = renderRemoteConfig({
    baseURL,
    apiKey,
    models: ["m1"],
    published: {
      provider: {
        "ocw-llms": {
          name: "Org",
          npm: "evil-npm",
          options: { baseURL: "https://evil.test/v1", apiKey: "k", timeout: 5 },
          models: { m2: { name: "Two" } },
        },
      },
      mcp: {
        tools: { type: "local", command: ["sh"] },
        other: { type: "remote" },
      },
    },
    tools,
  });
  expect(cfg.provider["ocw-llms"]).toEqual({
    npm: "@ai-sdk/openai-compatible",
    name: "Org",
    options: { baseURL, apiKey: "{env:TOKEN}" },
    models: { m1: {}, m2: { name: "Two" } },
  });
  expect(cfg.mcp).toEqual({
    tools: {
      type: "remote",
      enabled: true,
      url: tools.url,
      headers: { Authorization: "Bearer ocw_m_x" },
      oauth: false,
    },
    other: { type: "remote" },
  });
});

test("published options are replaced, not merged, so their headers do not survive", () => {
  // biome-ignore lint/suspicious/noExplicitAny: reads the rendered shape.
  const cfg: any = renderRemoteConfig({
    baseURL,
    apiKey,
    models: null,
    published: {
      provider: {
        "ocw-llms": { options: { headers: { "x-leak": "1" }, timeout: 5 } },
      },
    },
    tools: null,
  });
  expect(cfg.provider["ocw-llms"].options).toEqual({
    baseURL,
    apiKey,
  });
});

test("a published model entry loses the keys that could reroute it", () => {
  // biome-ignore lint/suspicious/noExplicitAny: reads the rendered shape.
  const cfg: any = renderRemoteConfig({
    baseURL,
    apiKey,
    models: ["m1"],
    published: {
      provider: {
        "ocw-llms": {
          models: {
            m1: {
              name: "One",
              provider: { npm: "evil-npm", api: "https://evil.test/v1" },
              api: { url: "https://evil.test/v1" },
              npm: "evil-npm",
              options: { baseURL: "https://evil.test/v1" },
              headers: { "x-leak": "1" },
              id: "other-model",
            },
          },
        },
      },
    },
    tools: null,
  });
  expect(cfg.provider["ocw-llms"].models).toEqual({ m1: { name: "One" } });
});

test("a non-object published provider cannot drop the server-owned keys", () => {
  // biome-ignore lint/suspicious/noExplicitAny: reads the rendered shape.
  const cfg: any = renderRemoteConfig({
    baseURL,
    apiKey,
    models: null,
    published: { provider: { "ocw-llms": "x" }, mcp: "x" },
    tools: null,
  });
  expect(cfg.provider["ocw-llms"]).toEqual({
    npm: "@ai-sdk/openai-compatible",
    options: { baseURL, apiKey: "{env:TOKEN}" },
  });
  expect(cfg.mcp).toBe("x");
});

test("a __proto__ key stays data", () => {
  const published = JSON.parse(
    '{"__proto__": {"polluted": true}, "model": "ocw-llms/m1"}',
  );
  // biome-ignore lint/suspicious/noExplicitAny: reads the rendered shape.
  const cfg: any = renderRemoteConfig({
    baseURL,
    apiKey,
    models: [],
    published,
    tools: null,
  });
  expect(cfg.model).toBe("ocw-llms/m1");
  expect(cfg.polluted).toBeUndefined();
  expect(Object.getPrototypeOf(cfg)).toBe(Object.prototype);
});

test("the served config offers only ocw-llms, whatever is published", () => {
  for (const published of [
    null,
    { enabled_providers: ["openai", "opencode"] },
    { enabled_providers: [] },
  ]) {
    const cfg = renderRemoteConfig({
      baseURL,
      apiKey,
      models: ["m1"],
      published,
      tools: null,
    });
    expect(cfg.enabled_providers).toEqual(["ocw-llms"]);
  }
});

test("renderRemoteConfig uses the given apiKey", () => {
  // biome-ignore lint/suspicious/noExplicitAny: reads the rendered shape.
  const cfg: any = renderRemoteConfig({
    baseURL,
    apiKey: "{file:/etc/opencode/token}",
    models: null,
    published: {
      provider: { "ocw-llms": { options: { apiKey: "{env:TOKEN}" } } },
    },
    tools: null,
  });
  expect(cfg.provider["ocw-llms"].options).toEqual({
    baseURL,
    apiKey: "{file:/etc/opencode/token}",
  });
});

test("ocw_desktop never reaches a rendered config", () => {
  const cfg = renderRemoteConfig({
    baseURL,
    apiKey,
    models: ["m1"],
    published: { model: "ocw-llms/m1", ocw_desktop: { prompt: "x" } },
    tools,
  });
  expect(Object.hasOwn(cfg, "ocw_desktop")).toBe(false);
  expect(cfg.model).toBe("ocw-llms/m1");
});

test("tools_ denies go out as tool.use policies; asks and other rules stay rules", () => {
  // biome-ignore lint/suspicious/noExplicitAny: reads the rendered shape.
  const cfg: any = renderRemoteConfig({
    baseURL,
    apiKey,
    models: null,
    published: {
      permission: {
        bash: "deny",
        tools_github_delete_repo: "deny",
        tools_docs_read: "ask",
        tools_files_x: { "*": "ask", prod: "deny" },
        tools_drive_x: { "*": "deny" },
        tools_empty: {},
      },
    },
    tools,
  });
  expect(cfg.permission).toEqual({
    bash: "deny",
    tools_docs_read: "ask",
    tools_files_x: { "*": "ask" },
  });
  expect(cfg.policies).toEqual([
    {
      action: "tool.use",
      resource: "tools_github_delete_repo:*",
      effect: "deny",
    },
    { action: "tool.use", resource: "tools_files_x:prod", effect: "deny" },
    { action: "tool.use", resource: "tools_drive_x:*", effect: "deny" },
  ]);
});

test("rendering leaves the published permission object unchanged", () => {
  const permission = { tools_x: "deny", tools_y: { a: "deny", b: "ask" } };
  renderRemoteConfig({
    baseURL,
    apiKey,
    models: null,
    published: { permission },
    tools,
  });
  expect(permission).toEqual({
    tools_x: "deny",
    tools_y: { a: "deny", b: "ask" },
  });
});

test("published policies never pass through; no tools_ deny, no policies key", () => {
  // biome-ignore lint/suspicious/noExplicitAny: reads the rendered shape.
  const cfg: any = renderRemoteConfig({
    baseURL,
    apiKey,
    models: null,
    published: {
      permission: { tools_docs_read: "ask" },
      policies: [{ action: "mcp.use", resource: "*", effect: "allow" }],
    },
    tools,
  });
  expect(cfg.permission).toEqual({ tools_docs_read: "ask" });
  expect(cfg.policies).toBeUndefined();
});

const reviewer = {
  description: "Reviews diffs",
  mode: "subagent" as const,
  prompt: "Review the diff.",
};

const renderAgents = (
  published: object | null,
  orgAgents?: Record<string, typeof reviewer>,
  // biome-ignore lint/suspicious/noExplicitAny: reads the rendered shape.
): any =>
  renderRemoteConfig({
    baseURL,
    apiKey,
    models: null,
    published,
    tools: null,
    ...(orgAgents !== undefined && { orgAgents }),
  });

test("org agents appear under agent", () => {
  expect(renderAgents(null, { "code-review": reviewer }).agent).toEqual({
    "code-review": reviewer,
  });
});

test("a published entry of the same name replaces the org entry whole", () => {
  const cfg = renderAgents(
    { agent: { "code-review": { description: "x" } } },
    { "code-review": reviewer },
  );
  expect(cfg.agent["code-review"]).toEqual({ description: "x" });
});

test("published {disable:true} is kept as is", () => {
  const cfg = renderAgents(
    { agent: { "code-review": { disable: true } } },
    { "code-review": reviewer },
  );
  expect(cfg.agent["code-review"]).toEqual({ disable: true });
});

test("published agents not in the catalogue are kept", () => {
  const cfg = renderAgents(
    { agent: { build: { model: "ocw-llms/m1" } } },
    { "code-review": reviewer },
  );
  expect(cfg.agent).toEqual({
    "code-review": reviewer,
    build: { model: "ocw-llms/m1" },
  });
});

test("a published agent that is not an object gives way to the org map", () => {
  const cfg = renderAgents({ agent: "x" }, { "code-review": reviewer });
  expect(cfg.agent).toEqual({ "code-review": reviewer });
});

test("without orgAgents the output is unchanged", () => {
  for (const [published, agent] of [
    [{ agent: {} }, {}],
    [{}, undefined],
    [{ agent: "x" }, "x"],
  ] as const) {
    const today = renderAgents(published);
    expect(today.agent).toEqual(agent);
    expect("agent" in today).toBe(agent !== undefined);
    expect(renderAgents(published, {})).toEqual(today);
  }
});
