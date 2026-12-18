import { act } from "react";
import { afterEach, expect, it } from "vitest";
import {
  alertText,
  at,
  button,
  cleanup,
  confirmWith,
  field,
  form,
  ME,
  noContent,
  refuse,
  row,
  serve,
  statusText,
  writes,
} from "../test-admin";

afterEach(cleanup);

const EDITOR = "Org config editor";
const version = (v: number, published = false) => ({
  version: v,
  published,
  createdBy: "u1",
  createdByEmail: null as string | null,
  createdAt: "2026-12-10T12:00:00.000Z",
  publishedAt: published ? "2026-12-10T12:01:00.000Z" : null,
});
const V1 = { instructions: ["a.md"], model: "ocw-llms/m1" };
const V2 = { instructions: ["a.md", "b.md"], model: "ocw-llms/m1" };

/** Two versions, v2 published, with `more` replacing or adding entries. */
function page(more: Record<string, unknown> = {}) {
  return serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/org-config/versions": {
      versions: [version(2, true), version(1)],
    },
    "GET /api/admin/org-config/versions/2": { version: 2, config: V2 },
    "GET /api/admin/org-config/versions/1": { version: 1, config: V1 },
    "POST /api/admin/org-config/validate": noContent,
    ...more,
  });
}

const area = (c: HTMLElement) =>
  form(c, EDITOR)?.querySelector("textarea") as HTMLTextAreaElement;
async function typeConfig(c: HTMLElement, text: string) {
  await act(async () => {
    area(c).value = text;
    area(c).dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const click = (b: HTMLButtonElement) => act(async () => b.click());
const editorAlerts = (c: HTMLElement) =>
  [...(form(c, EDITOR)?.querySelectorAll('[role="alert"]') ?? [])].map(
    (e) => e.textContent,
  );
const REPLACES =
  "It replaces version 2 as the org config CLI users and workspaces load the next time they start.";
const invalid422 = () =>
  Response.json(
    {
      error: "invalid_config",
      details: [
        {
          path: "$.mcp",
          message: "MCP reaches users only through vMCP's tools entry",
        },
      ],
    },
    { status: 422 },
  );
const paths = (calls: Request[]) =>
  writes(calls).map((r) => new URL(r.url).pathname);
const gets = (calls: Request[], path: string) =>
  calls.filter((r) => r.method === "GET" && new URL(r.url).pathname === path)
    .length;

it("no versions offers Seed", async () => {
  const seed = {
    provider: { "ocw-llms": { name: "Open CoWork", models: { m1: {} } } },
  };
  const calls = page({
    "GET /api/admin/org-config/versions": { versions: [] },
    "POST /api/admin/org-config/seed": { config: seed },
  });
  const c = await at("/admin/org-config");
  expect(c.textContent).toContain("No versions yet");
  expect(area(c).value).toBe("");
  await click(button(c, "Seed from the offered models"));
  expect(JSON.parse(area(c).value)).toEqual(seed);
  expect(statusText(c)).toContain(
    "Seeded from the offered models. Nothing is saved until you save it.",
  );
  expect(writes(calls).map((r) => new URL(r.url).pathname)).toEqual([
    "/api/admin/org-config/seed",
  ]);
  // Seeding changes nothing on the server, so the list is not reloaded.
  expect(gets(calls, "/api/admin/org-config/versions")).toBe(1);
});

it("seed refusals show inside the editor", async () => {
  page({
    "GET /api/admin/org-config/versions": { versions: [] },
    "POST /api/admin/org-config/seed": () =>
      refuse(503, "models_not_configured"),
  });
  const c = await at("/admin/org-config");
  await click(button(c, "Seed from the offered models"));
  expect(editorAlerts(c)).toEqual(["Models are not configured on this server"]);
});

it("seed with no model key yet says how to get one", async () => {
  page({
    "GET /api/admin/org-config/versions": { versions: [] },
    "POST /api/admin/org-config/seed": () => refuse(503, "no_model_keys"),
  });
  const c = await at("/admin/org-config");
  await click(button(c, "Seed from the offered models"));
  expect(editorAlerts(c)[0]).toMatch(
    /^No model list yet: no one holds a model key\./,
  );
});

it("loads the published config into the editor and lists versions", async () => {
  page();
  const c = await at("/admin/org-config");
  expect(JSON.parse(area(c).value)).toEqual(V2);
  expect(row(c, "Published").textContent).toContain("2");
  expect(row(c, "Draft").textContent).toContain("1");
  expect(row(c, "Published").textContent).toContain("by u1");
  expect(button(c, "Seed from the offered models")).toBeUndefined();
  expect(button(c, "Publish this version: version 2")).toBeUndefined();
  expect(button(c, "Publish this version: version 1")).toBeDefined();
  const hint = form(c, EDITOR)?.textContent;
  expect(hint).toContain("the tools MCP entry when MCP is enabled");
  expect(hint).toContain("checked against an allow-list");
  expect(hint).not.toContain("Use {env:TOKEN}");
});

it("names each version's creator by email when the server knows it", async () => {
  page({
    "GET /api/admin/org-config/versions": {
      versions: [
        { ...version(2, true), createdByEmail: "ada@x.test" },
        { ...version(1), createdByEmail: null },
      ],
    },
  });
  const c = await at("/admin/org-config");
  expect(row(c, "Published").textContent).toContain("by ada@x.test");
  expect(row(c, "Published").textContent).not.toContain("u1");
  expect(row(c, "Draft").textContent).toContain("by u1");
});

it("invalid JSON is refused before any request", async () => {
  const calls = page();
  const c = await at("/admin/org-config");
  await typeConfig(c, "{ not json");
  const confirm = confirmWith(true);
  for (const label of ["Validate", "Save draft", "Publish"]) {
    await click(button(c, label));
    expect(editorAlerts(c)[0]).toMatch(/^Not valid JSON/);
  }
  await typeConfig(c, "[1]");
  await click(button(c, "Save draft"));
  expect(editorAlerts(c)).toEqual(["The config must be a JSON object"]);
  expect(confirm).not.toHaveBeenCalled();
  expect(writes(calls)).toEqual([]);
});

it("Validate asks the server and saves nothing", async () => {
  const calls = page();
  const c = await at("/admin/org-config");
  await click(button(c, "Validate"));
  expect(statusText(c)).toContain("The org config passes the rules.");
  expect(paths(calls)).toEqual(["/api/admin/org-config/validate"]);
  expect(await writes(calls)[0]?.json()).toEqual({ config: V2 });
});

it("Validate shows the server's rule errors by path", async () => {
  page({ "POST /api/admin/org-config/validate": invalid422 });
  const c = await at("/admin/org-config");
  await click(button(c, "Validate"));
  expect(editorAlerts(c)[0]).toContain(
    "$.mcp: MCP reaches users only through vMCP's tools entry",
  );
});

it("Publish validates before the confirm, so a 422 never follows a yes", async () => {
  const calls = page({ "POST /api/admin/org-config/validate": invalid422 });
  const c = await at("/admin/org-config");
  const confirm = confirmWith(true);
  await click(button(c, "Publish"));
  expect(confirm).not.toHaveBeenCalled();
  expect(paths(calls)).toEqual(["/api/admin/org-config/validate"]);
  expect(editorAlerts(c)[0]).toContain("$.mcp");
});

it("422 shows each error by path", async () => {
  const calls = page({
    "POST /api/admin/org-config/versions": () =>
      Response.json(
        {
          error: "invalid_config",
          details: [
            {
              path: "$.a",
              message:
                "{env:…} is not allowed; the server adds {env:TOKEN} itself",
            },
            {
              path: "$.mcp",
              message: "MCP reaches users only through vMCP's tools entry",
            },
          ],
        },
        { status: 422 },
      ),
  });
  const c = await at("/admin/org-config");
  await typeConfig(c, '{"a": "{env:HOME}", "mcp": {"tools": {}}}');
  await click(button(c, "Save draft"));
  const items = [
    ...(form(c, EDITOR)?.querySelectorAll('[role="alert"] li') ?? []),
  ].map((li) => li.textContent);
  expect(items).toEqual([
    "$.a: {env:…} is not allowed; the server adds {env:TOKEN} itself",
    "$.mcp: MCP reaches users only through vMCP's tools entry",
  ]);
  expect(await writes(calls)[0]?.json()).toEqual({
    config: { a: "{env:HOME}", mcp: { tools: {} } },
  });
  expect(gets(calls, "/api/admin/org-config/versions")).toBe(1);
});

it("Save draft posts the config and reloads the list", async () => {
  const calls = page({
    "POST /api/admin/org-config/versions": () =>
      Response.json({ version: 3 }, { status: 201 }),
  });
  const c = await at("/admin/org-config");
  await typeConfig(c, '{"x": 1}');
  await click(button(c, "Save draft"));
  expect(await writes(calls)[0]?.json()).toEqual({ config: { x: 1 } });
  expect(statusText(c)).toContain("Saved version 3. It is not published.");
  expect(gets(calls, "/api/admin/org-config/versions")).toBe(2);
  // Versions are immutable: the unchanged published version is not fetched again.
  expect(gets(calls, "/api/admin/org-config/versions/2")).toBe(1);
  // The editor keeps what was typed.
  expect(area(c).value).toBe('{"x": 1}');
});

it("Publish saves then publishes the new version after a confirm", async () => {
  const calls = page({
    "POST /api/admin/org-config/versions": () =>
      Response.json({ version: 3 }, { status: 201 }),
    "POST /api/admin/org-config/versions/3/publish": noContent,
  });
  const c = await at("/admin/org-config");
  await typeConfig(c, '{"x": 1}');
  const no = confirmWith(false);
  await click(button(c, "Publish"));
  expect(no.mock.calls[0]?.[0]).toBe(
    `Save this config as a new version and publish it? ${REPLACES}`,
  );
  expect(paths(calls)).toEqual(["/api/admin/org-config/validate"]);
  confirmWith(true);
  await click(button(c, "Publish"));
  expect(paths(calls)).toEqual([
    "/api/admin/org-config/validate",
    "/api/admin/org-config/validate",
    "/api/admin/org-config/versions",
    "/api/admin/org-config/versions/3/publish",
  ]);
  expect(statusText(c)).toContain("Version 3 is published.");
});

it("Publish this version rolls back after a confirm", async () => {
  const calls = page({
    "POST /api/admin/org-config/versions/1/publish": noContent,
  });
  const c = await at("/admin/org-config");
  const confirm = confirmWith(true);
  await click(button(c, "Publish this version: version 1"));
  expect(confirm.mock.calls[0]?.[0]).toBe(`Publish version 1? ${REPLACES}`);
  expect(writes(calls).map((r) => new URL(r.url).pathname)).toEqual([
    "/api/admin/org-config/versions/1/publish",
  ]);
  expect(statusText(c)).toContain("Version 1 is published.");
  expect(gets(calls, "/api/admin/org-config/versions")).toBe(2);
});

it("a rollback refusal shows by path in the versions section", async () => {
  page({
    "POST /api/admin/org-config/versions/1/publish": () =>
      Response.json(
        {
          error: "invalid_config",
          details: [{ path: "$.$schema", message: "unexpected $schema" }],
        },
        { status: 422 },
      ),
  });
  const c = await at("/admin/org-config");
  confirmWith(true);
  await click(button(c, "Publish this version: version 1"));
  const versions = c.querySelector('section[aria-label="Versions"]');
  expect(versions?.querySelector('[role="alert"]')?.textContent).toContain(
    "$.$schema: unexpected $schema",
  );
  expect(editorAlerts(c)).toEqual([]);
});

it("View shows a line diff against the published version and Close returns focus", async () => {
  page();
  const c = await at("/admin/org-config");
  const view = button(c, "View: version 1");
  view.focus();
  await click(view);
  const diff = c.querySelector('section[aria-label="Version 1"]');
  expect(document.activeElement?.textContent).toBe("Version 1");
  const removed = [...(diff?.querySelectorAll("del") ?? [])].map((e) =>
    e.textContent?.trim(),
  );
  expect(removed).toEqual(['"a.md",', '"b.md"']);
  const added = [...(diff?.querySelectorAll("ins") ?? [])].map((e) =>
    e.textContent?.trim(),
  );
  expect(added).toEqual(['"a.md"']);
  await click(button(c, "Close"));
  expect(c.querySelector('section[aria-label="Version 1"]')).toBeNull();
  expect(document.activeElement).toBe(view);
});

it("a failed list load shows an alert", async () => {
  page({
    "GET /api/admin/org-config/versions": () => refuse(500, "internal_error"),
  });
  const c = await at("/admin/org-config");
  expect(alertText(c)).toEqual(["The request failed"]);
});

it("the confirm names the published version even when its config did not load", async () => {
  page({
    "GET /api/admin/org-config/versions/2": () => refuse(500, "internal_error"),
    "POST /api/admin/org-config/versions/1/publish": noContent,
  });
  const c = await at("/admin/org-config");
  const confirm = confirmWith(false);
  await click(button(c, "Publish this version: version 1"));
  expect(confirm.mock.calls[0]?.[0]).toBe(`Publish version 1? ${REPLACES}`);
});

it("View says there is no diff when the published config did not load", async () => {
  page({
    "GET /api/admin/org-config/versions/2": () => refuse(500, "internal_error"),
  });
  const c = await at("/admin/org-config");
  await click(button(c, "View: version 1"));
  const panel = c.querySelector('section[aria-label="Version 1"]');
  expect(panel?.textContent).toContain(
    "The published version 2 did not load, so there is no diff.",
  );
  expect(panel?.textContent).not.toContain("Nothing is published");
});

it("View on the published version shows it without fetching it again", async () => {
  const calls = page();
  const c = await at("/admin/org-config");
  await click(button(c, "View: version 2"));
  expect(
    c.querySelector('section[aria-label="Version 2"]')?.textContent,
  ).toContain("This is the published version.");
  expect(gets(calls, "/api/admin/org-config/versions/2")).toBe(1);
});

it("seed asks before replacing typed text", async () => {
  const calls = page({
    "GET /api/admin/org-config/versions": { versions: [] },
    "POST /api/admin/org-config/seed": { config: { a: 1 } },
  });
  const c = await at("/admin/org-config");
  await typeConfig(c, '{"mine": true}');
  const confirm = confirmWith(false);
  await click(button(c, "Seed from the offered models"));
  expect(confirm.mock.calls[0]?.[0]).toBe(
    "Replace the editor text with the seed?",
  );
  expect(writes(calls)).toEqual([]);
  expect(area(c).value).toBe('{"mine": true}');
});

const pretty = (config: object) => JSON.stringify(config, null, 2);

it("Open in editor loads the version's JSON", async () => {
  page();
  const c = await at("/admin/org-config");
  await typeConfig(c, '{"mine": true}');
  await click(button(c, "View: version 2"));
  const confirm = confirmWith(true);
  await click(button(c, "Open in editor"));
  expect(confirm.mock.calls[0]?.[0]).toBe(
    "Replace the editor text with version 2?",
  );
  expect(area(c).value).toBe(pretty(V2));
  expect(document.activeElement).toBe(area(c));
});

it("declining keeps the editor text", async () => {
  page();
  const c = await at("/admin/org-config");
  await typeConfig(c, '{"mine": true}');
  await click(button(c, "View: version 1"));
  confirmWith(false);
  await click(button(c, "Open in editor"));
  expect(area(c).value).toBe('{"mine": true}');
});

it("an unedited editor is replaced without asking", async () => {
  page();
  const c = await at("/admin/org-config");
  await click(button(c, "View: version 1"));
  const confirm = confirmWith(true);
  await click(button(c, "Open in editor"));
  expect(confirm).not.toHaveBeenCalled();
  expect(area(c).value).toBe(pretty(V1));
});

it("opening a version clears the editor's earlier alert", async () => {
  page();
  const c = await at("/admin/org-config");
  await typeConfig(c, "{ not json");
  await click(button(c, "Validate"));
  expect(editorAlerts(c)[0]).toMatch(/^Not valid JSON/);
  await click(button(c, "View: version 1"));
  confirmWith(true);
  await click(button(c, "Open in editor"));
  expect(area(c).value).toBe(pretty(V1));
  expect(editorAlerts(c)).toEqual([]);
});

const ASK = "Ask before these tools";
const BACKENDS = {
  "GET /api/admin/mcp/backends": {
    backends: [
      { id: "docs", title: "Docs" },
      { id: "github", title: "GitHub" },
    ],
  },
};
const askList = (c: HTMLElement) =>
  [...(form(c, ASK)?.querySelectorAll("li code") ?? [])].map(
    (e) => e.textContent,
  );
const askAlerts = (c: HTMLElement) =>
  [...(form(c, ASK)?.querySelectorAll('[role="alert"]') ?? [])].map(
    (e) => e.textContent,
  );
async function addAsk(c: HTMLElement, backend: string, tool: string) {
  field(c, ASK, "backend").value = backend;
  field(c, ASK, "tool").value = tool;
  await click(button(c, "Add"));
}

it("the ask form adds a tool to the draft and Save posts it", async () => {
  const calls = page({
    ...BACKENDS,
    "POST /api/admin/org-config/versions": () =>
      Response.json({ version: 3 }, { status: 201 }),
  });
  const c = await at("/admin/org-config");
  expect(field(c, ASK, "backend").tagName).toBe("SELECT");
  await addAsk(c, "github", "create_issue");
  const one = { ...V2, permission: { tools_github_create_issue: "ask" } };
  expect(JSON.parse(area(c).value)).toEqual(one);
  expect(askList(c)).toEqual(["tools_github_create_issue"]);
  expect(statusText(c)).toContain(
    "tools_github_create_issue is set to ask in the editor. Nothing is saved until you save it.",
  );
  expect(field(c, ASK, "tool").value).toBe("");

  await addAsk(c, "docs", "");
  expect(askList(c)).toEqual(["tools_github_create_issue", "tools_docs_*"]);
  expect(writes(calls)).toEqual([]);
  await click(button(c, "Save draft"));
  expect(await writes(calls)[0]?.json()).toEqual({
    config: {
      ...V2,
      permission: { tools_github_create_issue: "ask", "tools_docs_*": "ask" },
    },
  });
});

it("Remove takes out only that ask entry", async () => {
  const calls = page(BACKENDS);
  const c = await at("/admin/org-config");
  await typeConfig(
    c,
    '{"permission": {"edit": "deny", "tools_a_b": "ask", "tools_a_c": "ask", "tools_d_*": "deny"}}',
  );
  expect(askList(c)).toEqual(["tools_a_b", "tools_a_c"]);
  await click(button(c, "Remove tools_a_b"));
  expect(JSON.parse(area(c).value)).toEqual({
    permission: { edit: "deny", tools_a_c: "ask", "tools_d_*": "deny" },
  });
  expect(askList(c)).toEqual(["tools_a_c"]);
  // The pressed button is gone, so focus goes to the form's legend, not the page.
  expect(document.activeElement?.textContent).toBe(ASK);
  expect(writes(calls)).toEqual([]);
});

it("the ask form says where the rules reach", async () => {
  page(BACKENDS);
  const c = await at("/admin/org-config");
  const copy = form(c, ASK)?.textContent;
  for (const sentence of [
    "Members are asked before these tools run, in the OpenCode CLI, in browser workspaces and in the desktop app.",
    "In the CLI this is the default, and a member can turn it off.",
    "In a workspace, a member's own config can't turn it off.",
    "A desktop app gets the rules the next time it starts, and puts them back if its config file is edited.",
    "Automations never receive these rules.",
  ]) {
    expect(copy).toContain(sentence);
  }
});

it.each(["{ not json", "[1]"])(
  "the ask form leaves invalid JSON alone: %s",
  async (text) => {
    page(BACKENDS);
    const c = await at("/admin/org-config");
    await typeConfig(c, text);
    await addAsk(c, "docs", "read");
    expect(askAlerts(c)).toEqual(["Fix the JSON first."]);
    expect(area(c).value).toBe(text);
    expect(editorAlerts(c)).toEqual([]);
  },
);

it("the ask form never starts over when a published config did not load", async () => {
  page({
    ...BACKENDS,
    "GET /api/admin/org-config/versions/2": () => refuse(500, "internal_error"),
  });
  const c = await at("/admin/org-config");
  await addAsk(c, "docs", "read");
  expect(askAlerts(c)).toEqual([
    "The published config did not load. Reload the page first.",
  ]);
  expect(area(c).value).toBe("");
});

it("a later load never replaces text typed after a failed one", async () => {
  let down = true;
  page({
    "GET /api/admin/org-config/versions/2": () =>
      down
        ? refuse(500, "internal_error")
        : Response.json({ version: 2, config: V2 }),
    "POST /api/admin/org-config/versions": () =>
      Response.json({ version: 3 }, { status: 201 }),
  });
  const c = await at("/admin/org-config");
  const typed = '{"instructions": ["c.md"]}';
  await typeConfig(c, typed);
  down = false;
  await click(button(c, "Save draft"));
  expect(statusText(c)).toContain("Saved version 3. It is not published.");
  expect(area(c).value).toBe(typed);
});

it("the ask form starts a config when nothing is published", async () => {
  page({
    ...BACKENDS,
    "GET /api/admin/org-config/versions": { versions: [version(1)] },
  });
  const c = await at("/admin/org-config");
  expect(area(c).value).toBe("");
  await addAsk(c, "docs", "read");
  expect(askAlerts(c)).toEqual([]);
  expect(JSON.parse(area(c).value)).toEqual({
    permission: { tools_docs_read: "ask" },
  });
});

it("the ask form tells a permission set for every tool from a covering deny", async () => {
  page(BACKENDS);
  const c = await at("/admin/org-config");
  const everyTool = '{"permission": "ask"}';
  await typeConfig(c, everyTool);
  await addAsk(c, "docs", "read");
  expect(askAlerts(c)).toEqual([
    "Edit permission in the JSON: it is set for every tool.",
  ]);
  expect(area(c).value).toBe(everyTool);

  const denied = '{"permission": {"tools_*": "deny"}}';
  await typeConfig(c, denied);
  await addAsk(c, "docs", "read");
  expect(askAlerts(c)).toEqual([
    "Nothing was added: a deny in the JSON overlaps tools_docs_read, and an ask could undo it.",
  ]);
  expect(area(c).value).toBe(denied);
});

it("the ask form falls back to a typed backend id", async () => {
  page({
    "GET /api/admin/mcp/backends": () => refuse(503, "cluster_unavailable"),
  });
  const c = await at("/admin/org-config");
  expect(field(c, ASK, "backend").tagName).toBe("INPUT");
  await addAsk(c, "github", "create_issue");
  expect(askList(c)).toEqual(["tools_github_create_issue"]);
  expect(alertText(c)).toEqual([]);
});

// askKey would turn a typed pattern into a key that matches no tool, and only spaces into every tool.
it.each(["read_*", "  "])(
  "the ask form takes no wildcard or space in a tool name: %j",
  async (tool) => {
    page(BACKENDS);
    const c = await at("/admin/org-config");
    await addAsk(c, "docs", tool);
    expect(askList(c)).toEqual([]);
  },
);

it("replacing the editor text asks first after an ask form edit", async () => {
  page(BACKENDS);
  const c = await at("/admin/org-config");
  await addAsk(c, "docs", "read");
  await click(button(c, "View: version 1"));
  const confirm = confirmWith(true);
  await click(button(c, "Open in editor"));
  expect(confirm).toHaveBeenCalledOnce();
  expect(askList(c)).toEqual([]);
});
