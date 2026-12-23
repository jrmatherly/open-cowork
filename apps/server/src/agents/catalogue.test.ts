import { accepts } from "@open-cowork/contract";
import { expect, test } from "vitest";
import { EMPTY_CATALOG } from "../skills/catalog.js";
import { testSkill } from "../testing/agents.js";
import { reachableTools, skillsOf, toolCatalogue } from "./catalogue.js";

const ro = (name: string) => ({ name, write: false });
const rw = (name: string) => ({ name, write: true });

test("catalogue_lists_reachable_backends_with_blocked_flags", () => {
  const body = toolCatalogue(
    [
      ro("context7_resolve"),
      ro("context7_query-docs"),
      rw("GitHub_create_issue"),
      ro("a_b_x"),
      ro("a_y"),
      ro(`a_${"z".repeat(129)}`),
      ro("search_capabilities"),
    ],
    ["GitHub", "a", "a_b", "context7", "empty"],
    {
      connections: { GitHub: "block" },
      tools: { context7: { "query-docs": "ask", resolve: "allow" } },
    },
    ["block-backend:GitHub", "context7_query-docs"],
  );
  expect(accepts.personalAgentToolCatalog(body)).toBe(true);
  const tool = (
    name: string,
    write: boolean,
    access: string,
    chosen: string | null,
  ) => ({
    name,
    title: name,
    write,
    access,
    chosen,
    lockedByOrganization: false,
    organizationRule: null,
  });
  const connection = (b: string, blocked: boolean, tools: unknown[]) => ({
    connectionId: b,
    name: b,
    available: true,
    blocked,
    onlyChosenTools: false,
    lockedByOrganization: false,
    sharedLogin: null,
    canShareLogin: false,
    tools,
  });
  expect(body.connections).toEqual([
    connection("GitHub", true, [tool("create_issue", true, "block", null)]),
    connection("a", false, [tool("y", false, "allow", null)]),
    connection("a_b", false, [tool("x", false, "allow", null)]),
    connection("context7", false, [
      tool("query-docs", false, "block", "ask"),
      tool("resolve", false, "allow", "allow"),
    ]),
  ]);
});

test("the_catalogue_lists_every_org_skill_on", () => {
  const catalog = {
    ...EMPTY_CATALOG,
    skills: [testSkill("brand-voice"), testSkill("pdf-forms")],
  };
  const skills = skillsOf(catalog, []);
  expect(accepts.personalAgentToolCatalog({ connections: [], skills })).toBe(
    true,
  );
  expect(skills).toEqual(
    ["brand-voice", "pdf-forms"].map((name) => ({
      id: name,
      capability: `plugin:org-skills:${name}`,
      name,
      title: name,
      description: `About ${name}.`,
      granted: true,
    })),
  );
});

test("a_long_skill_description_is_cut_to_500", () => {
  const catalog = {
    ...EMPTY_CATALOG,
    skills: [testSkill("long", "d".repeat(1024))],
  };
  const skills = skillsOf(catalog, []);
  expect(accepts.personalAgentToolCatalog({ connections: [], skills })).toBe(
    true,
  );
  expect(skills[0]?.description).toBe("d".repeat(500));
});

test("catalogue_keeps_logins_off", () => {
  const body = toolCatalogue([ro("c_t")], ["c"], {}, []);
  expect(accepts.personalAgentToolCatalog(body)).toBe(true);
  expect(body.connections[0]).toMatchObject({
    sharedLogin: null,
    canShareLogin: false,
    lockedByOrganization: false,
  });
  expect(toolCatalogue([], ["c"], {}, [])).toEqual({ connections: [] });
});

test("reachable_tools_follows_pages_over_sse", async () => {
  const methods: string[] = [];
  const page = (id: number, tools: unknown[], nextCursor?: string) =>
    new Response(
      `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: { tools, nextCursor } })}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  const vmcp = (async (_url, init) => {
    if (init?.method === "DELETE") {
      methods.push("DELETE");
      return new Response(null, { status: 200 });
    }
    const body = JSON.parse(String(init?.body));
    methods.push(body.method);
    if (body.method === "initialize")
      return Response.json(
        { jsonrpc: "2.0", id: body.id, result: {} },
        { headers: { "mcp-session-id": "s1" } },
      );
    if (body.method === "notifications/initialized")
      return new Response(null, { status: 202 });
    return body.params.cursor === undefined
      ? page(
          body.id,
          [{ name: "a_x", annotations: { readOnlyHint: true } }],
          "p2",
        )
      : page(body.id, [{ name: "a_y" }, { name: 7 }]);
  }) as typeof fetch;
  expect(await reachableTools("http://v/mcp", "t", vmcp)).toEqual([
    { name: "a_x", write: false },
    { name: "a_y", write: true },
  ]);
  expect(methods).toEqual([
    "initialize",
    "notifications/initialized",
    "tools/list",
    "tools/list",
    "DELETE",
  ]);
});

test("reachable_tools_reports_what_failed", async () => {
  const down = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  expect(await reachableTools("http://v/mcp", "t", down)).toEqual({
    error: "network",
  });
  const refused = (async () =>
    new Response(null, { status: 401 })) as typeof fetch;
  expect(await reachableTools("http://v/mcp", "t", refused)).toEqual({
    error: "initialize_http_401",
  });
});
