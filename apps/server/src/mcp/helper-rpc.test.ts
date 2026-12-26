import { createHash } from "node:crypto";
import { accepts, type ConnectionActionPayload } from "@open-cowork/contract";
import { expect, test } from "vitest";
import {
  type OrgAgent,
  type OrgSkill,
  type SkillCatalog,
  type SkillFile,
  skillFileUrl,
} from "../skills/catalog.js";
import {
  HELPER_PROTOCOL_VERSIONS,
  helperRpc,
  pageServers,
  type Reply,
} from "./helper-rpc.js";

const sha256hex = (b: Uint8Array | string) =>
  createHash("sha256").update(b).digest("hex");

const file = (skill: string, path: string, bytes: Uint8Array): SkillFile => ({
  path,
  url: skillFileUrl(skill, path),
  digest: `sha256:${sha256hex(bytes)}`,
  size: bytes.length,
  bytes,
});

const skill = (
  name: string,
  description: string,
  markdown = `---\nname: ${name}\n---\n${name.toUpperCase()}-BODY`,
  files: SkillFile[] = [],
): OrgSkill => {
  const raw = Buffer.from(markdown, "utf8");
  return {
    name,
    capability: `plugin:org-skills:${name}`,
    url: `skill://${name}/SKILL.md`,
    description,
    markdown,
    digest: `sha256:${sha256hex(raw)}`,
    size: raw.length,
    files,
  };
};
const PLAIN = Buffer.from("plain text\n", "utf8");
const BOM_TEXT = Buffer.from([
  0xef,
  0xbb,
  0xbf,
  ...Buffer.from("bom text\r\n"),
]);
const BINARY = new Uint8Array([0xff, 0x00, 0xfe, 0x80]);
const TDD_FILES = [
  file("tdd", "bin/blob.bin", BINARY),
  file("tdd", "docs/with space.md", BOM_TEXT),
  file("tdd", "notes.txt", PLAIN),
];
const AGENTS: OrgAgent[] = [
  {
    name: "code-review",
    configObjectId: "cob_codereview",
    description: "Reviews diffs.",
    instructions: "Review the diff.",
    mode: "primary",
  },
  {
    name: "test-writer",
    configObjectId: "cob_testwriter",
    description: "",
    instructions: 'Write "tests".\n\nThen run them. \u2713',
    mode: "subagent",
  },
];
const CATALOG: SkillCatalog = {
  revision: "r1",
  pluginName: "Org skills",
  skills: [
    skill(
      "tdd",
      "Test driven development, red then green.",
      undefined,
      TDD_FILES,
    ),
    skill(
      "unslop",
      "Plain prose without filler.",
      "\ufeff---\r\nname: unslop\r\n---\r\nUNSLOP-BODY\r\n",
    ),
  ],
  agents: AGENTS,
  skippedAgents: [],
};

const rpc = (
  method: string,
  params?: unknown,
  id: number | null = 1,
  catalog?: SkillCatalog,
  // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
): any =>
  helperRpc(
    {
      jsonrpc: "2.0",
      ...(id !== null && { id }),
      method,
      ...(params !== undefined && { params }),
    },
    catalog,
  );

const call = (name: string, args: unknown, catalog?: SkillCatalog) =>
  rpc("tools/call", { name, arguments: args }, 1, catalog).body.result;

const text = (result: { content: { type: string; text: string }[] }) =>
  result.content.map((c) => c.text).join("\n");

test("helper_initialize_echoes_supported_versions", () => {
  for (const v of HELPER_PROTOCOL_VERSIONS) {
    const r = rpc("initialize", {
      protocolVersion: v,
      capabilities: {},
      clientInfo: { name: "t", version: "1" },
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: v,
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "openwork-helper", version: "1" },
      },
    });
  }
  expect(
    rpc("initialize", { protocolVersion: "1999-01-01" }).body.result
      .protocolVersion,
  ).toBe("2025-06-18");
});

test("helper_notification_is_202_empty", () => {
  expect(rpc("notifications/initialized", undefined, null)).toEqual({
    status: 202,
    body: null,
  });
  expect(rpc("notifications/cancelled", { requestId: 1 }, null)).toEqual({
    status: 202,
    body: null,
  });
});

test("helper_lists_four_read_only_tools", () => {
  const { tools } = rpc("tools/list").body.result;
  expect(tools.map((t: { name: string }) => t.name)).toEqual([
    "search_capabilities",
    "execute_capability",
    "get_skill",
    "list_skills",
  ]);
  expect(tools[2].inputSchema).toEqual({
    type: "object",
    properties: { name: { type: "string" } },
    required: ["name"],
  });
  expect(tools[3].inputSchema).toEqual({ type: "object", properties: {} });
  expect(tools[0].inputSchema).toEqual({
    type: "object",
    properties: { query: { type: "string" }, intent: { type: "string" } },
  });
  expect(tools[1].inputSchema).toEqual({
    type: "object",
    properties: { name: { type: "string" }, arguments: { type: "object" } },
    required: ["name"],
  });
  for (const t of tools) expect(t.annotations).toEqual({ readOnlyHint: true });
});

test("search_capabilities_returns_fixed_text", () => {
  const a = call("search_capabilities", {});
  const b = call("search_capabilities", { query: "slack", intent: "post" });
  expect(a.isError).not.toBe(true);
  expect(text(a)).toBe(text(b));
  expect(text(a)).toMatch(/already listed/);
});

test("execute_capability_names_direct_tool_and_is_error", () => {
  const r = call("execute_capability", {
    name: "github:create_issue",
    arguments: {},
  });
  expect(r.isError).toBe(true);
  expect(text(r)).toContain("github_create_issue");
});

test("helper_accepts_string_arguments", () => {
  expect(
    text(
      call("execute_capability", { name: "a:b", arguments: '{"text":"hi"}' }),
    ),
  ).toContain("a_b");
  expect(
    text(call("execute_capability", { name: "a:b", arguments: "null" })),
  ).toContain("a_b");
  expect(text(call("execute_capability", '{"name":"a:b"}'))).toContain("a_b");
  const bad = call("execute_capability", "{");
  expect(bad.isError).toBe(true);
  expect(text(bad)).not.toContain("_b");
});

test("execute_capability_rejects_malformed_name", () => {
  for (const name of ["no-colon", "a:b:c", "", "a b:c"]) {
    const r = call("execute_capability", { name, arguments: {} });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/<backend>:<tool>/);
  }
});

test("helper_unknown_tool_and_method", () => {
  expect(
    rpc("tools/call", { name: "nope", arguments: {} }).body.error.code,
  ).toBe(-32602);
  expect(rpc("prompts/list").body.error.code).toBe(-32601);
  expect(helperRpc("not json-rpc")).toMatchObject({
    status: 400,
    body: { error: { code: -32600 } },
  });
  expect(helperRpc({ id: 1, method: "tools/list" }).status).toBe(400);
});

test("get_skill_returns_the_markdown_for_each_name_form", () => {
  for (const name of ["tdd", "skill:tdd", "plugin:org-skills:tdd"]) {
    const r = call("get_skill", { name }, CATALOG);
    expect(r.isError).not.toBe(true);
    expect(text(r)).toBe(CATALOG.skills[0]?.markdown);
  }
  expect(text(call("get_skill", '{"name":"unslop"}', CATALOG))).toBe(
    CATALOG.skills[1]?.markdown,
  );
});

test("get_skill_unknown_name_points_at_list_skills", () => {
  const r = call("get_skill", { name: "nope" }, CATALOG);
  expect(r.isError).toBe(true);
  expect(text(r)).toBe(
    'No skill named "nope". Call list_skills to see the names.',
  );
  expect(call("get_skill", {}, CATALOG).isError).toBe(true);
});

test("get_skill_for_a_skill_creator_says_where_skills_are_created", () => {
  const where =
    "Skills can't be created through this server. If your organization lets members create skills, create one in the OpenWork desktop app, under Library, Add, Skill.";
  for (const name of [
    "create-skill",
    "skill-creator",
    "skill:skill-creator",
    "plugin:openwork:create-skill",
  ]) {
    for (const catalog of [CATALOG, undefined]) {
      const r = call("get_skill", { name }, catalog);
      expect(r.isError, name).toBe(true);
      expect(text(r), name).toBe(where);
    }
  }
  // The organization's own skill of that name still answers.
  const own = skill("skill-creator", "Ours.");
  expect(
    text(
      call(
        "get_skill",
        { name: "skill-creator" },
        { ...CATALOG, skills: [own] },
      ),
    ),
  ).toBe(own.markdown);
});

test("get_skill_with_no_catalog_says_none_are_available", () => {
  const empty = { ...CATALOG, skills: [] };
  for (const catalog of [undefined, empty]) {
    const r = call("get_skill", { name: "tdd" }, catalog);
    expect(r.isError).toBe(true);
    expect(text(r)).toBe(
      "No organization skills are available on this server.",
    );
  }
});

test("execute_capability_returns_a_skill_and_keeps_the_tool_answer", () => {
  for (const name of ["skill:tdd", "plugin:org-skills:tdd"]) {
    const r = call("execute_capability", { name, arguments: {} }, CATALOG);
    expect(r.isError).not.toBe(true);
    expect(text(r)).toBe(CATALOG.skills[0]?.markdown);
  }
  const tool = call(
    "execute_capability",
    { name: "github:create_issue", arguments: {} },
    CATALOG,
  );
  expect(tool.isError).toBe(true);
  expect(text(tool)).toContain("github_create_issue");
  expect(
    text(
      call("execute_capability", { name: "plugin:x", arguments: {} }, CATALOG),
    ),
  ).toContain("plugin_x");
});

test("list_skills_names_capability_and_description", () => {
  const r = call("list_skills", {}, CATALOG);
  expect(r.isError).not.toBe(true);
  expect(text(r)).toContain(
    "- tdd (plugin:org-skills:tdd): Test driven development, red then green.",
  );
  expect(text(r)).toContain("- unslop (plugin:org-skills:unslop): ");
  const none = call("list_skills", {});
  expect(none.isError).not.toBe(true);
  expect(text(none)).toBe(
    "No organization skills are available on this server.",
  );
});

test("search_capabilities_with_skills_does_not_say_there_is_nothing_more", () => {
  const t = text(call("search_capabilities", {}, CATALOG));
  expect(t).toContain("already listed");
  expect(t).not.toContain("nothing more to add");
});

test("a_connect_card_carries_the_search_text_unchanged", () => {
  // Byte for byte: a search without a card must answer exactly as before.
  const head =
    "Your organization's tools are already listed on this server. Call them by their listed names";
  const card: ConnectionActionPayload = {
    schemaVersion: "1",
    connectionId: "github",
    connectionName: "GitHub",
    state: "needs_connection",
    actor: "member",
    message: "m",
    action: {
      type: "connect",
      label: "Connect",
      surface: "openwork_your_connections",
    },
  };
  const body = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "search_capabilities", arguments: { query: "tdd" } },
  };
  const result = (reply: Reply) => (reply.body as { result: object }).result;
  for (const [catalog, today] of [
    [undefined, `${head}; this search has nothing more to add.`],
    [
      CATALOG,
      `${head}.\n\nOrganization skills matching your search:\n- tdd (plugin:org-skills:tdd): Test driven development, red then green.`,
    ],
  ] as const) {
    expect(result(helperRpc(body, catalog))).toEqual({
      content: [{ type: "text", text: today }],
    });
    const structuredContent = { text: today, connectionStatus: card };
    expect(result(helperRpc(body, catalog, card))).toEqual({
      content: [{ type: "text", text: JSON.stringify(structuredContent) }],
      structuredContent,
    });
  }
});

test("search_capabilities_adds_matching_skills", () => {
  const hit = text(
    call("search_capabilities", { query: "TEST driven" }, CATALOG),
  );
  expect(hit).toContain("Organization skills matching your search:");
  expect(hit).toContain("- tdd (plugin:org-skills:tdd)");
  expect(hit).not.toContain("unslop");
  for (const args of [{ query: "<no value>" }, {}, { query: "zzz" }]) {
    expect(text(call("search_capabilities", args, CATALOG))).toContain(
      "Skills are listed by list_skills.",
    );
  }
  expect(text(call("search_capabilities", { query: "tdd" }))).toBe(
    text(call("search_capabilities", {})),
  );
  expect(text(call("search_capabilities", {}))).toContain(
    "nothing more to add",
  );
});

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const read = (uri: string, catalog: SkillCatalog | undefined = CATALOG): any =>
  rpc("resources/read", { uri }, 1, catalog).body;
const content = (uri: string, catalog?: SkillCatalog) =>
  read(uri, catalog).result.contents[0];
const index = (catalog?: SkillCatalog) =>
  JSON.parse(content("skill://index.json", catalog).text);

test("initialize_advertises_resources", () => {
  expect(
    rpc("initialize", { protocolVersion: "2025-06-18" }).body.result
      .capabilities,
  ).toEqual({ tools: {}, resources: {} });
});

test("resources_list_has_both_indexes_each_skill_and_each_file", () => {
  const { resources } = rpc("resources/list", {}, 1, CATALOG).body.result;
  expect(resources.map((r: { uri: string }) => r.uri)).toEqual([
    "skill://index.json",
    "agent://index.json",
    "skill://tdd/SKILL.md",
    "skill://tdd/bin/blob.bin",
    "skill://tdd/docs/with%20space.md",
    "skill://tdd/notes.txt",
    "skill://unslop/SKILL.md",
  ]);
  expect(resources[0].mimeType).toBe("application/json");
  expect(resources[1]).toEqual({
    uri: "agent://index.json",
    name: "agents.json",
    mimeType: "application/json",
  });
  expect(resources[2].mimeType).toBe("text/markdown");
});

test("the_index_lists_each_vetted_backend_once", () => {
  const uri = "openwork://connect/mcp-servers/index.json";
  const pages = pageServers("https://cowork.example.com/", ["board", "notion"]);
  const ask = (method: string, params: object, p?: typeof pages) =>
    // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
    helperRpc({ jsonrpc: "2.0", id: 1, method, params }, CATALOG, undefined, p)
      .body as any;
  const uris = (p?: typeof pages) =>
    ask("resources/list", {}, p).result.resources.map(
      (r: { uri: string }) => r.uri,
    );
  expect(uris(pages).filter((u: string) => u === uri)).toHaveLength(1);
  for (const none of [undefined, []]) {
    expect(uris(none)).not.toContain(uri);
    expect(ask("resources/read", { uri }, none).error.code).toBe(-32002);
  }
  const [content] = ask("resources/read", { uri }, pages).result.contents;
  expect(content.mimeType).toBe("application/json");
  // The client's schema: `name` and a null `description` are required.
  expect(JSON.parse(content.text)).toEqual({
    schemaVersion: "openwork.connect/mcp-servers/1",
    servers: ["board", "notion"].map((b) => ({
      connectionId: b,
      name: b,
      description: null,
      url: `https://cowork.example.com/mcp/agent/connections/${b}`,
      exposeDirectly: false,
    })),
  });
});

test("every_caller_gets_the_same_two_templates", () => {
  const templates = (catalog?: SkillCatalog) =>
    rpc("resources/templates/list", {}, 1, catalog).body.result
      .resourceTemplates;
  // Fixed text: vMCP takes the first match in text order, so the private one must sort before a broad `skill://{…}`.
  expect(
    templates(CATALOG).map((t: { uriTemplate: string }) => t.uriTemplate),
  ).toEqual(["skill://private-{id}/SKILL.md", "skill://{name}/{+path}"]);
  expect(templates()).toEqual(templates(CATALOG));
});

test("skill_index_is_accepted_by_the_client_schema", () => {
  const body = index();
  expect(accepts.skillIndex(body)).toBe(true);
  const tdd = CATALOG.skills[0] as OrgSkill;
  expect(body.skills[0]).toEqual({
    name: "tdd",
    type: "skill-md",
    description: "Test driven development, red then green.",
    url: "skill://tdd/SKILL.md",
    capability: "plugin:org-skills:tdd",
    digest: tdd.digest,
    size: tdd.size,
    pluginName: "Org skills",
    files: TDD_FILES.map(({ path, digest, size }) => ({ path, digest, size })),
  });
  expect(body.skills[1]).not.toHaveProperty("files");
  expect(body).not.toHaveProperty("delivery");
  expect(body.skills[0]).not.toHaveProperty("setup");
  expect(content("skill://index.json").mimeType).toBe("application/json");
});

test("index_digest_matches_the_served_body", () => {
  const { skills } = index();
  expect(skills).toHaveLength(2);
  for (const s of skills) {
    const got = content(s.url);
    expect(got.mimeType).toBe("text/markdown");
    expect(`sha256:${sha256hex(got.text)}`).toBe(s.digest);
  }
  expect(content("skill://unslop/SKILL.md").text.charCodeAt(0)).toBe(0xfeff);
});

test("file_is_read_at_the_encoded_uri_with_its_digest", () => {
  for (const f of TDD_FILES.slice(1)) {
    const got = content(f.url);
    expect(got.uri).toBe(f.url);
    expect(`sha256:${sha256hex(Buffer.from(got.text, "utf8"))}`).toBe(f.digest);
  }
  expect(content("skill://tdd/docs/with%20space.md").text.charCodeAt(0)).toBe(
    0xfeff,
  );
});

test("a_binary_file_is_served_as_a_blob", () => {
  const got = content("skill://tdd/bin/blob.bin");
  expect(got).toEqual({
    uri: "skill://tdd/bin/blob.bin",
    blob: Buffer.from(BINARY).toString("base64"),
  });
});

test("an_unknown_resource_is_error_32002", () => {
  for (const uri of [
    "skill://nope/SKILL.md",
    "agent://code-review",
    "stub://x",
    undefined,
  ]) {
    expect(read(uri as string).error).toEqual({
      code: -32002,
      message: "Resource not found",
    });
  }
});

test("resources_read_ignores_the_sync_meta", () => {
  const withMeta = rpc(
    "resources/read",
    {
      uri: "skill://index.json",
      _meta: { "io.openwork/skills": { known: {}, revision: "x" } },
    },
    1,
    CATALOG,
  ).body.result;
  expect(withMeta).toEqual(read("skill://index.json").result);
});

test("an_empty_catalog_serves_an_empty_index", () => {
  const body = JSON.parse(
    rpc("resources/read", { uri: "skill://index.json" }).body.result.contents[0]
      .text,
  );
  expect(body).toEqual({
    $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
    skills: [],
  });
  expect(accepts.skillIndex(body)).toBe(true);
  expect(
    rpc("resources/list").body.result.resources.map(
      (r: { uri: string }) => r.uri,
    ),
  ).toEqual(["skill://index.json", "agent://index.json"]);
});

test("agent_index_is_accepted_by_the_client_schema", () => {
  const got = content("agent://index.json");
  expect(got.uri).toBe("agent://index.json");
  expect(got.mimeType).toBe("application/json");
  const body = JSON.parse(got.text);
  expect(accepts.pluginAgentIndex(body)).toBe(true);
  // Exact: the client reads these seven keys and no others.
  expect(body).toEqual({
    agents: AGENTS.map((a) => ({
      pluginId: "plg_orgagents",
      configObjectId: a.configObjectId,
      name: a.name,
      pluginName: "Org agents",
      description: a.description,
      instructions: a.instructions,
      mode: a.mode,
    })),
  });
});

test("agent_index_carries_a_32_KiB_body_unchanged", () => {
  const instructions = "\u00e9\n".repeat(32 * 1024).slice(0, 32 * 1024);
  const catalog = {
    ...CATALOG,
    agents: [{ ...AGENTS[0], instructions } as OrgAgent],
  };
  const { agents } = JSON.parse(content("agent://index.json", catalog).text);
  expect(agents[0].instructions).toBe(instructions);
});

test("an_empty_catalog_serves_no_agents", () => {
  const { contents } = rpc("resources/read", { uri: "agent://index.json" }).body
    .result;
  expect(contents[0].text).toBe('{"agents":[]}');
});
