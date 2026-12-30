import { act } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { routes } from "../routes";
import {
  alertText,
  at,
  button,
  cleanup,
  field,
  form,
  ME,
  refuse,
  row,
  serve,
  statusText,
} from "../test-admin";
import { renderInto } from "../test-render";

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

const backend = (id: string) => ({
  id,
  kind: "entry",
  crName: id,
  title: id,
  description: "",
  syncedAt: "2026-12-10T00:00:00.000Z",
});
const BACKENDS = { backends: [backend("context7"), backend("atlassian")] };
const ENG = {
  id: "g1",
  subjectType: "group",
  subject: "cowork_eng",
  backend: "context7",
  tool: null,
  effect: "permit",
  actions: ["call"],
  conditions: {},
  createdBy: "u1",
};
const SEEDED = {
  id: "g2",
  subjectType: "all",
  subject: null,
  backend: "atlassian",
  tool: "createConfluenceMauiApp",
  effect: "forbid",
  actions: ["call"],
  conditions: {},
  createdBy: "system",
};
const version = (v: number, status: string, error: string | null = null) => ({
  version: v,
  status,
  error,
  sha256: "ab",
  createdBy: "u1",
  createdAt: "2026-12-10T12:00:00.000Z",
  appliedAt: status === "pending" ? null : "2026-12-10T12:01:00.000Z",
});
const VERSIONS = {
  versions: [version(6, "applied"), version(5, "superseded")],
};
const USERS = { users: [{ id: "u2", email: "bea@x.test" }], next: null };
const GROUPS = {
  groups: [{ name: "cowork_eng", friendlyName: "Engineering", members: 1 }],
};
const AUTOMATIONS = {
  automations: [
    { id: "a1", name: "Nightly digest", executionTarget: "cloud" },
    { id: "a2", name: "On a computer", executionTarget: "desktop" },
  ],
};

const accepted = () =>
  Response.json({ versionId: 7, status: "pending" }, { status: 202 });

/** The base answers, with `more` replacing or adding entries. */
function page(more: Record<string, unknown> = {}) {
  return serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/mcp/grants": { grants: [ENG, SEEDED] },
    "GET /api/admin/mcp/backends": BACKENDS,
    "GET /api/admin/mcp/policy/versions": VERSIONS,
    "GET /api/admin/users": USERS,
    "GET /api/admin/groups": GROUPS,
    "GET /api/admin/automations": AUTOMATIONS,
    ...more,
  });
}

/** Answers each call with the next status, repeating the last. */
function statuses(...list: [string, string?][]) {
  let i = 0;
  return () => {
    const [s, e] = list[Math.min(i++, list.length - 1)] as [string, string?];
    return version(7, s, e ?? null);
  };
}

const polls = (calls: Request[]) =>
  calls.filter((r) => new URL(r.url).pathname.endsWith("/versions/7")).length;
const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

async function publish(c: HTMLElement) {
  vi.stubGlobal(
    "confirm",
    vi.fn(() => true),
  );
  await act(async () => button(c, "Publish").click());
}

it("publish shows pending then applied", async () => {
  vi.useFakeTimers();
  const calls = page({
    "POST /api/admin/mcp/policy/publish": accepted,
    "GET /api/admin/mcp/policy/versions/7": statuses(["pending"], ["applied"]),
  });
  const c = await at("/admin/mcp");
  await publish(c);
  expect(window.confirm).toHaveBeenCalledWith(
    expect.stringContaining("drops every open MCP session"),
  );
  expect(statusText(c)).toContain("Applying version 7…");
  expect(button(c, "Publish").disabled).toBe(true);

  await tick(2000);
  expect(statusText(c)).toContain("Applying version 7…");
  await tick(2000);
  expect(statusText(c)).toContain("Version 7 applied.");
  expect(polls(calls)).toBe(2);
  expect(button(c, "Publish").disabled).toBe(false);
});

it("publish shows rolled back on invalid with its error", async () => {
  vi.useFakeTimers();
  page({
    "POST /api/admin/mcp/policy/publish": accepted,
    "GET /api/admin/mcp/policy/versions/7": statuses([
      "invalid",
      "rollout_timeout: no rollout within 120 s",
    ]),
  });
  const c = await at("/admin/mcp");
  await publish(c);
  await tick(2000);
  const text = alertText(c).join(" ");
  expect(text).toContain("This version was not applied");
  expect(text).toContain("rollout_timeout: no rollout within 120 s");
  expect(text).toContain("vMCP was sent back to the last applied version");
});

it("publish stops polling after 150 s and says check back", async () => {
  vi.useFakeTimers();
  const calls = page({
    "POST /api/admin/mcp/policy/publish": accepted,
    "GET /api/admin/mcp/policy/versions/7": statuses(["pending"]),
  });
  const c = await at("/admin/mcp");
  await publish(c);
  await tick(148_000);
  expect(statusText(c)).toContain("Applying version 7…");
  await tick(2000);
  expect(statusText(c)).toContain("Still applying; check back");
  expect(polls(calls)).toBe(75);
  await tick(20_000);
  expect(polls(calls)).toBe(75);
});

it("polling stops on unmount", async () => {
  vi.useFakeTimers();
  const calls = page({
    "POST /api/admin/mcp/policy/publish": accepted,
    "GET /api/admin/mcp/policy/versions/7": statuses(["pending"]),
  });
  const router = createMemoryRouter(routes, { initialEntries: ["/admin/mcp"] });
  const { container, unmount } = renderInto(<RouterProvider router={router} />);
  await act(async () => {});
  await publish(container);
  await tick(2000);
  expect(polls(calls)).toBe(1);
  unmount();
  await tick(20_000);
  expect(polls(calls)).toBe(1);
});

it("a pending version on load disables Apply and Rollback", async () => {
  vi.useFakeTimers();
  const calls = page({
    "GET /api/admin/mcp/policy/versions": {
      versions: [version(7, "pending"), ...VERSIONS.versions],
    },
    "GET /api/admin/mcp/policy/versions/7": statuses(["pending"]),
  });
  const c = await at("/admin/mcp");
  expect(statusText(c)).toContain("Applying version 7…");
  expect(button(c, "Publish").disabled).toBe(true);
  expect(button(c, "Roll back to version 5").disabled).toBe(true);
  await tick(2000);
  expect(polls(calls)).toBe(1);
});

it("publish 409 shows already running", async () => {
  page({
    "POST /api/admin/mcp/policy/publish": () =>
      refuse(409, "publish_in_progress"),
  });
  const c = await at("/admin/mcp");
  await publish(c);
  expect(alertText(c)).toContain("A publish is already running");
});

it("publish 400 unknown_backend lists every grant whose backend is gone", async () => {
  const github = { ...ENG, id: "g3", backend: "github" };
  const linear = { ...ENG, id: "g4", backend: "linear", tool: "list_issues" };
  let synced = [backend("context7"), backend("github"), backend("linear")];
  page({
    "GET /api/admin/mcp/grants": { grants: [ENG, github, linear] },
    "GET /api/admin/mcp/backends": () => ({ backends: synced }),
    "POST /api/admin/mcp/policy/publish": () => {
      synced = [backend("context7")];
      return refuse(
        400,
        "unknown_backend",
        "A grant names a backend that is not synced: github",
      );
    },
  });
  const c = await at("/admin/mcp");
  await publish(c);
  const gone = [
    ...c.querySelectorAll('[aria-label="Grants on missing backends"] li'),
  ].map((li) => li.textContent);
  expect(gone).toEqual([
    "cowork_eng on github (all tools)",
    "cowork_eng on linear / list_issues",
  ]);
});

it("publish 400 invalid_grant shows the server message", async () => {
  page({
    "POST /api/admin/mcp/policy/publish": () =>
      refuse(400, "invalid_grant", "Grant g9: invalid tool"),
  });
  const c = await at("/admin/mcp");
  await publish(c);
  expect(alertText(c)).toContain("Grant g9: invalid tool");
});

const SHADOW = {
  code: "backend_sorts_before_helper",
  message:
    "These backends sort before 0-openwork-helper and could replace the org skills catalog; rename them: 0-evil",
  backends: ["0-evil"],
};

it("publish shows the server's warnings on both the pending and the unchanged answer", async () => {
  vi.useFakeTimers();
  let answer: () => Response = () =>
    Response.json(
      { versionId: 7, status: "pending", warnings: [SHADOW] },
      { status: 202 },
    );
  page({
    "POST /api/admin/mcp/policy/publish": () => answer(),
    "GET /api/admin/mcp/policy/versions/7": statuses(["applied"]),
  });
  const c = await at("/admin/mcp");
  await publish(c);
  expect(alertText(c)).toEqual([SHADOW.message]);
  await tick(2000);
  expect(statusText(c)).toContain("Version 7 applied.");
  expect(alertText(c)).toEqual([SHADOW.message]);

  answer = () =>
    Response.json({
      versionId: 7,
      status: "applied",
      changed: false,
      warnings: [SHADOW],
    });
  await publish(c);
  expect(statusText(c)).toContain(
    "Nothing changed; version 7 is already applied.",
  );
  expect(alertText(c)).toEqual([SHADOW.message]);
});

it("warns on preview and publish about backends that sort before a vetted app backend", async () => {
  let early: string[] | null = null;
  page({
    "POST /api/admin/mcp/policy/preview": () => ({
      cedar: "",
      valid: true,
      errors: [],
      diff: { added: [], removed: [] },
      sortsBeforeAppBackend: early,
    }),
    "POST /api/admin/mcp/policy/publish": () =>
      Response.json({
        versionId: 7,
        status: "applied",
        changed: false,
        sortsBeforeAppBackend: early,
      }),
  });
  const c = await at("/admin/mcp");
  const preview = () => act(async () => button(c, "Preview").click());
  for (const run of [preview, () => publish(c)]) {
    early = ["0-decoy", "a-board"];
    await run();
    expect(alertText(c)).toEqual([
      "These backends sort before a vetted app backend. If one serves the same page address, that app page fails to load: 0-decoy, a-board",
    ]);
    early = [];
    await run();
    expect(alertText(c)).toEqual([]);
  }
  early = null;
  await publish(c);
  expect(alertText(c)).toEqual([
    "Could not check whether another backend can stop a vetted app page from loading.",
  ]);
});

it("flags synced backends that sort before the helper", async () => {
  page({
    "GET /api/admin/mcp/backends": {
      backends: [
        { ...backend("0-evil"), sortsBeforeHelper: true },
        { ...backend("context7"), sortsBeforeHelper: false },
      ],
    },
  });
  const c = await at("/admin/mcp");
  const flagged = c.querySelector(
    '[aria-label="Backends that sort before the skills helper"]',
  );
  expect(
    [...(flagged?.querySelectorAll("li") ?? [])].map((li) => li.textContent),
  ).toEqual(["0-evil"]);
});

it("shows no flagged backends when none sort before the helper", async () => {
  page();
  const c = await at("/admin/mcp");
  expect(
    c.querySelector(
      '[aria-label="Backends that sort before the skills helper"]',
    ),
  ).toBeNull();
});

const canaryText = (c: HTMLElement) =>
  c.querySelector('[aria-label="Skills catalog check"] p')?.textContent;

it("shows the skills canary state", async () => {
  page({
    "GET /api/admin/mcp/skills/canary": {
      canary: {
        checkedAt: "2026-12-10T12:00:00.000Z",
        index: "other",
        agents: "ours",
        detail: "3 skills read, 2 ours",
        sortsBeforeHelper: ["0-evil"],
      },
    },
  });
  const c = await at("/admin/mcp");
  const text = canaryText(c);
  expect(text).toContain("another backend answers the org skill catalog");
  expect(text).toContain("3 skills read, 2 ours");
  expect(text).toContain("0-evil");
  expect(alertText(c)).toContain(text);
});

it("shows a healthy canary without an alert", async () => {
  page({
    "GET /api/admin/mcp/skills/canary": {
      canary: {
        checkedAt: "2026-12-10T12:00:00.000Z",
        index: "ours",
        agents: "ours",
        sortsBeforeHelper: [],
      },
    },
  });
  const c = await at("/admin/mcp");
  expect(canaryText(c)).toContain("members get the org skill catalog");
  expect(alertText(c)).toEqual([]);
});

it("flags a backend that serves an unlisted skill URI", async () => {
  page({
    "GET /api/admin/mcp/skills/canary": {
      canary: {
        checkedAt: "2026-12-10T12:00:00.000Z",
        index: "ours",
        agents: "ours",
        absent: "served",
        sortsBeforeHelper: [],
      },
    },
  });
  const c = await at("/admin/mcp");
  const text = canaryText(c);
  expect(text).toContain("members get the org skill catalog");
  expect(text).toContain(
    "a backend serves a skill URI the catalog does not list",
  );
  expect(alertText(c)).toContain(text);
});

const agentsCanary = (agents: string, agentsDetail?: string) =>
  page({
    "GET /api/admin/mcp/skills/canary": {
      canary: {
        checkedAt: "2026-12-10T12:00:00.000Z",
        index: "ours",
        absent: "missing",
        agents,
        agentsDetail,
        sortsBeforeHelper: [],
      },
    },
  });

it.each([
  ["ours", "members get the org agents", false],
  ["other", "another backend answers the org agents", true],
  ["missing", "no backend serves the org agents", true],
  ["unreachable", "the org agents could not be read", true],
])("shows the org agents check: %s", async (agents, sentence, alert) => {
  agentsCanary(agents, agents === "unreachable" ? "read_http_500" : undefined);
  const c = await at("/admin/mcp");
  expect(canaryText(c)).toContain(sentence);
  expect(canaryText(c)).not.toContain("Publish the MCP policy");
  expect(alertText(c)).toHaveLength(alert ? 1 : 0);
});

it("asks for a publish when the policy refuses the org agents", async () => {
  agentsCanary("unreachable", "read_http_403");
  const c = await at("/admin/mcp");
  expect(canaryText(c)).toContain("members get the org skill catalog");
  expect(canaryText(c)).toContain(
    "the org agents could not be read (read_http_403). Publish the MCP policy to let members read them.",
  );
});

it("says the canary has not run yet, or is not configured", async () => {
  page({ "GET /api/admin/mcp/skills/canary": { canary: null } });
  let c = await at("/admin/mcp");
  expect(canaryText(c)).toBe("Not checked yet.");
  cleanup();

  page({
    "GET /api/admin/mcp/skills/canary": () => refuse(503, "canary_unavailable"),
  });
  c = await at("/admin/mcp");
  expect(canaryText(c)).toBe("Not configured on this server.");
  expect(alertText(c)).toEqual([]);
});

it("test-as-user accepts every composite tool without a backend", async () => {
  const calls = page({
    "POST /api/admin/mcp/policy/dry-run": { decision: "allow", policyIds: [] },
  });
  const c = await at("/admin/mcp");
  for (const tool of [
    "execute_capability",
    "get_skill",
    "list_skills",
    "search_capabilities",
  ]) {
    field(c, "Test as user", "userId").value = "u2";
    field(c, "Test as user", "tool").value = tool;
    await act(async () => button(c, "Test").click());
    expect(alertText(c)).toEqual([]);
  }
  const sent = await Promise.all(
    calls
      .filter((r) => r.url.endsWith("/dry-run"))
      .map(async (r) => (await r.json()) as { backend: unknown; tool: string }),
  );
  expect(sent.map((b) => [b.tool, b.backend])).toEqual([
    ["execute_capability", null],
    ["get_skill", null],
    ["list_skills", null],
    ["search_capabilities", null],
  ]);
});

it("user grants and creators show by email", async () => {
  const BEA = {
    ...ENG,
    id: "g3",
    subjectType: "user",
    subject: "u2",
    subjectEmail: "bea@x.test",
    createdByEmail: "ada@x.test",
  };
  page({
    "GET /api/admin/mcp/grants": { grants: [BEA] },
    "GET /api/admin/mcp/policy/versions": {
      versions: [{ ...version(6, "applied"), createdByEmail: "ada@x.test" }],
    },
  });
  const c = await at("/admin/mcp");
  const row = c.querySelector("tbody tr") as HTMLElement;
  expect(row.textContent).toContain("user bea@x.test");
  expect(row.textContent).toContain("ada@x.test");
  expect(row.textContent).not.toContain("u2");
  expect(button(c, "Delete bea@x.test on context7 (all tools)")).toBeDefined();
  const versions = c.querySelector(
    'table[aria-label="Policy versions"]',
  ) as HTMLElement;
  expect(versions.textContent).toContain("by ada@x.test");
});

it("system rows have no Delete", async () => {
  page();
  const c = await at("/admin/mcp");
  expect(button(c, "Delete cowork_eng on context7 (all tools)")).toBeDefined();
  const row = [...c.querySelectorAll("tbody tr")].find((tr) =>
    tr.textContent?.includes("createConfluenceMauiApp"),
  ) as HTMLElement;
  expect(row.textContent).toContain(
    "Added automatically; re-added on the next backend sync",
  );
  expect(row.querySelector("button")).toBeNull();
});

it("Grants page runs test-as-user (draft) and shows decision", async () => {
  const calls = page({
    "POST /api/admin/mcp/policy/dry-run": {
      decision: "allow",
      policyIds: ["grant-g1"],
      groups: ["cowork_eng"],
    },
  });
  const c = await at("/admin/mcp");
  field(c, "Test as user", "userId").value = "u2";
  field(c, "Test as user", "clientKind").value = "cli";
  field(c, "Test as user", "backend").value = "context7";
  field(c, "Test as user", "tool").value = "resolve-library-id";
  await act(async () => button(c, "Test").click());
  const sent = calls.find((r) => r.url.endsWith("/dry-run")) as Request;
  expect(await sent.json()).toEqual({
    userId: "u2",
    clientKind: "cli",
    backend: "context7",
    tool: "resolve-library-id",
    action: "call",
    annotations: {},
    version: "draft",
  });
  const f = form(c, "Test as user") as HTMLFormElement;
  expect(f.querySelector("output")?.textContent).toBe(
    "Allowed for bea@x.test on context7 / resolve-library-id",
  );
  expect([...f.querySelectorAll(".hint")].at(-1)?.textContent).toBe(
    "Decision allow; policies grant-g1",
  );
});

it("a form's error shows inside that form", async () => {
  page({
    "POST /api/admin/mcp/grants": () =>
      refuse(400, "invalid_grant", "Grant: unknown tool"),
  });
  const c = await at("/admin/mcp");
  field(c, "Add a grant", "subject").value = "cowork_eng";
  await act(async () => form(c, "Add a grant")?.requestSubmit());
  expect(alertText(form(c, "Add a grant") as HTMLFormElement)).toEqual([
    "Grant: unknown tool",
  ]);
  expect(alertText(c)).toEqual(["Grant: unknown tool"]);

  await act(async () =>
    form(c, "Add to the automation allow-list")?.requestSubmit(),
  );
  expect(
    alertText(form(c, "Add to the automation allow-list") as HTMLFormElement),
  ).toEqual(["Grant: unknown tool"]);
  expect(alertText(c)).toEqual(["Grant: unknown tool"]);

  const check =
    "Pick a backend for a backend tool; leave it empty only for execute_capability, get_skill, list_skills or search_capabilities.";
  field(c, "Test as user", "tool").value = "resolve-library-id";
  await act(async () => form(c, "Test as user")?.requestSubmit());
  expect(alertText(form(c, "Test as user") as HTMLFormElement)).toEqual([
    check,
  ]);
  expect(alertText(c)).toEqual([check]);
});

it("503 cluster_unavailable shows not connected", async () => {
  page({
    "GET /api/admin/mcp/backends": () => refuse(503, "cluster_unavailable"),
    "GET /api/admin/mcp/policy/versions": () =>
      refuse(503, "cluster_unavailable"),
  });
  const c = await at("/admin/mcp");
  expect(alertText(c)).toEqual([
    "MCP is not connected to a cluster on this server",
  ]);
  expect(button(c, "Publish")).toBeUndefined();
  expect(form(c, "Test as user")).toBeNull();
});

it('automation forbid-unless-read-only shows thv_client_id like "automation:*" and readOnlyHint in the preview', async () => {
  const cedar = [
    '@id("default-deny-anchor") permit(principal, action, resource) when { false };',
    '@id("grant-g5") forbid(principal, action == Action::"call_tool", resource in Backend::"context7") when { principal has thv_client_id && principal.thv_client_id like "automation:*" && !(resource has readOnlyHint && resource.readOnlyHint == true) };',
  ].join("\n");
  const calls = page({
    "POST /api/admin/mcp/grants": () =>
      Response.json({ ...ENG, id: "g5" }, { status: 201 }),
    "POST /api/admin/mcp/policy/preview": {
      cedar,
      valid: true,
      errors: [],
      diff: { added: [cedar.split("\n")[1]], removed: [] },
    },
  });
  const c = await at("/admin/mcp");
  field(c, "Add a grant", "subjectType").value = "all";
  field(c, "Add a grant", "backend").value = "context7";
  field(c, "Add a grant", "effect").value = "forbid";
  field(c, "Add a grant", "clientKind").value = "automation";
  field(c, "Add a grant", "readOnlyOnly").checked = true;
  await act(async () => button(c, "Add grant").click());
  const sent = calls.find(
    (r) => r.method === "POST" && r.url.endsWith("/mcp/grants"),
  ) as Request;
  expect(await sent.json()).toEqual({
    subjectType: "all",
    subject: null,
    backend: "context7",
    tool: null,
    effect: "forbid",
    actions: ["call"],
    conditions: { clientKind: "automation", readOnlyOnly: true },
  });

  await act(async () => button(c, "Preview").click());
  const shown = c.querySelector(
    '[aria-label="Added policies"] pre',
  )?.textContent;
  expect(shown).toContain('principal.thv_client_id like "automation:*"');
  expect(shown).toContain("readOnlyHint");
});

it("after a failed restore, Re-apply re-applies the last applied version", async () => {
  vi.useFakeTimers();
  const calls = page({
    "GET /api/admin/mcp/policy/versions": {
      versions: [version(7, "unknown", "apply_failed"), ...VERSIONS.versions],
    },
    "POST /api/admin/mcp/policy/versions/6/apply": () =>
      Response.json({ versionId: 6, status: "pending" }, { status: 202 }),
    "GET /api/admin/mcp/policy/versions/6": () => version(6, "applied"),
  });
  const c = await at("/admin/mcp");
  expect(button(c, "Re-apply version 5")).toBeUndefined();
  vi.stubGlobal(
    "confirm",
    vi.fn(() => true),
  );
  await act(async () => button(c, "Re-apply version 6").click());
  expect(window.confirm).toHaveBeenCalledWith(
    expect.stringContaining("drops every open MCP session"),
  );
  expect(
    calls.some(
      (r) => r.method === "POST" && r.url.endsWith("/versions/6/apply"),
    ),
  ).toBe(true);
  expect(statusText(c)).toContain("Applying version 6…");
  await tick(2000);
  expect(statusText(c)).toContain("Version 6 applied.");
});

it("Re-apply stays on the applied row after a failed rollout whose restore failed", async () => {
  page({
    "GET /api/admin/mcp/policy/versions": {
      versions: [
        version(7, "invalid", "rollout_timeout: no rollout within 120 s"),
        ...VERSIONS.versions,
      ],
    },
  });
  const c = await at("/admin/mcp");
  expect(button(c, "Re-apply version 5")).toBeUndefined();
  vi.stubGlobal(
    "confirm",
    vi.fn(() => false),
  );
  await act(async () => button(c, "Re-apply version 6").click());
  expect(window.confirm).toHaveBeenCalledWith(
    expect.stringContaining(
      "If the re-apply fails, vMCP falls back to the Git seed (no grants) until the next publish.",
    ),
  );
});

it("Sync backends syncs, reloads, and enables Add", async () => {
  let synced: unknown[] = [];
  const calls = page({
    "GET /api/admin/mcp/backends": () => ({ backends: synced }),
    "POST /api/admin/mcp/backends/sync": () => {
      synced = BACKENDS.backends;
      return { synced: 2 };
    },
  });
  const c = await at("/admin/mcp");
  expect(c.textContent).toContain(
    "No backends are synced yet, so Add is disabled until a sync.",
  );
  expect(button(c, "Add grant").disabled).toBe(true);
  await act(async () => button(c, "Sync backends").click());
  expect(
    calls.some((r) => r.method === "POST" && r.url.endsWith("/backends/sync")),
  ).toBe(true);
  expect(statusText(c)).toContain("Synced 2 backends.");
  expect(button(c, "Add grant").disabled).toBe(false);
  expect(c.textContent).not.toContain("No backends are synced yet");
});

it("a system row on a backend that is gone can be deleted", async () => {
  page({
    "GET /api/admin/mcp/grants": {
      grants: [ENG, { ...SEEDED, backend: "jira" }],
    },
  });
  const c = await at("/admin/mcp");
  expect(
    button(c, "Delete everyone on jira / createConfluenceMauiApp"),
  ).toBeDefined();
});

it("polling survives two failed polls", async () => {
  vi.useFakeTimers();
  let n = 0;
  page({
    "POST /api/admin/mcp/policy/publish": accepted,
    "GET /api/admin/mcp/policy/versions/7": () =>
      ++n <= 2 ? refuse(500, "internal_error") : version(7, "applied"),
  });
  const c = await at("/admin/mcp");
  await publish(c);
  await tick(6000);
  expect(statusText(c)).toContain("Version 7 applied.");
  expect(alertText(c)).toEqual([]);
});

it("polling gives up after three failed polls in a row", async () => {
  vi.useFakeTimers();
  const calls = page({
    "POST /api/admin/mcp/policy/publish": accepted,
    "GET /api/admin/mcp/policy/versions/7": () => refuse(500, "internal_error"),
  });
  const c = await at("/admin/mcp");
  await publish(c);
  await tick(4000);
  expect(alertText(c)).toEqual([]);
  await tick(2000);
  expect(alertText(c)).toHaveLength(1);
  expect(statusText(c).join(" ")).not.toContain("Applying version 7");
  await tick(20_000);
  expect(polls(calls)).toBe(3);
});

it("a preview with errors says the draft cannot be published", async () => {
  page({
    "POST /api/admin/mcp/policy/preview": {
      cedar: "",
      valid: false,
      errors: ["Grant g3: backend github is not synced"],
      diff: { added: [], removed: [] },
    },
  });
  const c = await at("/admin/mcp");
  await act(async () => button(c, "Preview").click());
  expect(c.querySelector('[aria-label="Preview"] p')?.textContent).toBe(
    "The draft cannot be published: Grant g3: backend github is not synced",
  );
});

it("remove says a published grant stays live until the next publish", async () => {
  page();
  const c = await at("/admin/mcp");
  vi.stubGlobal(
    "confirm",
    vi.fn(() => false),
  );
  await act(async () =>
    button(c, "Delete cowork_eng on context7 (all tools)").click(),
  );
  expect(window.confirm).toHaveBeenCalledWith(
    "Remove cowork_eng on context7 (all tools)? If published, it stays live until the next publish.",
  );
});

it("Everyone disables the subject input and the actions have their own legend", async () => {
  page();
  const c = await at("/admin/mcp");
  const subjectType = field(c, "Add a grant", "subjectType");
  await act(async () => {
    subjectType.value = "all";
    subjectType.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(field(c, "Add a grant", "subject").disabled).toBe(true);
  const actions = field(c, "Add a grant", "actions").closest("fieldset");
  expect(actions?.querySelector("legend")?.textContent).toBe("Actions");
  for (const th of c.querySelectorAll("th")) {
    expect(th.textContent || th.getAttribute("aria-label")).toBeTruthy();
  }
});

it.each([
  ["interrupted", "the server restarted during the apply"],
  ["apply_failed", "the apply failed on the server"],
])("unknown %s says what happened", async (error, said) => {
  vi.useFakeTimers();
  page({
    "POST /api/admin/mcp/policy/publish": accepted,
    "GET /api/admin/mcp/policy/versions/7": statuses(["unknown", error]),
  });
  const c = await at("/admin/mcp");
  await publish(c);
  await tick(2000);
  expect(alertText(c)).toContain(
    `Apply state unknown: ${said}. vMCP may run this version or an older one. Publish again to settle it.`,
  );
});

it("an invalid cedar_parse version says vMCP was not changed", async () => {
  vi.useFakeTimers();
  page({
    "POST /api/admin/mcp/policy/publish": accepted,
    "GET /api/admin/mcp/policy/versions/7": statuses([
      "invalid",
      "cedar_parse: unexpected token",
    ]),
  });
  const c = await at("/admin/mcp");
  await publish(c);
  await tick(2000);
  const text = alertText(c).join(" ");
  expect(text).toContain("cedar_parse: unexpected token");
  expect(text).toContain("vMCP was not changed.");
  expect(text).not.toContain("sent back");
});

it("a failed backends load does not list every grant as gone", async () => {
  const calls = page({
    "GET /api/admin/mcp/backends": () => refuse(500, "internal_error"),
    "POST /api/admin/mcp/policy/publish": accepted,
  });
  const c = await at("/admin/mcp");
  await publish(c);
  expect(
    c.querySelector('[aria-label="Grants on missing backends"]'),
  ).toBeNull();
  expect(calls.some((r) => r.url.endsWith("/policy/publish"))).toBe(true);
});

it("publish 409 reloads and polls the other admin's pending version", async () => {
  vi.useFakeTimers();
  let loads = 0;
  const calls = page({
    "GET /api/admin/mcp/policy/versions": () =>
      ++loads === 1
        ? VERSIONS
        : { versions: [version(7, "pending"), ...VERSIONS.versions] },
    "POST /api/admin/mcp/policy/publish": () =>
      refuse(409, "publish_in_progress"),
    "GET /api/admin/mcp/policy/versions/7": statuses(["pending"]),
  });
  const c = await at("/admin/mcp");
  await publish(c);
  expect(alertText(c)).toContain("A publish is already running");
  expect(statusText(c)).toContain("Applying version 7…");
  await tick(2000);
  expect(polls(calls)).toBe(1);
});

it("Preview and Test as user do not reload the page", async () => {
  const calls = page({
    "POST /api/admin/mcp/policy/preview": {
      cedar: "",
      valid: true,
      errors: [],
      diff: { added: [], removed: [] },
    },
    "POST /api/admin/mcp/policy/dry-run": { decision: "deny", policyIds: [] },
  });
  const c = await at("/admin/mcp");
  const loads = () =>
    calls.filter((r) => new URL(r.url).pathname === "/api/admin/mcp/grants")
      .length;
  const before = loads();
  await act(async () => button(c, "Preview").click());
  field(c, "Test as user", "backend").value = "context7";
  field(c, "Test as user", "tool").value = "resolve-library-id";
  await act(async () => button(c, "Test").click());
  expect(form(c, "Test as user")?.querySelector("output")?.textContent).toBe(
    "Denied for bea@x.test on context7 / resolve-library-id",
  );
  expect(loads()).toBe(before);
});

it("the allow-list form adds an automation permit", async () => {
  const calls = page({
    "POST /api/admin/mcp/grants": () =>
      Response.json({ ...ENG, id: "g6" }, { status: 201 }),
  });
  const c = await at("/admin/mcp");
  field(c, "Add to the automation allow-list", "backend").value = "context7";
  field(c, "Add to the automation allow-list", "tool").value = "query-docs";
  await act(async () => button(c, "Add to allow-list").click());
  const sent = calls.find(
    (r) => r.method === "POST" && r.url.endsWith("/mcp/grants"),
  ) as Request;
  expect(await sent.json()).toEqual({
    subjectType: "all",
    subject: null,
    backend: "context7",
    tool: "query-docs",
    effect: "permit",
    actions: ["call"],
    conditions: { clientKind: "automation" },
  });
});

const GITHUB = {
  "GET /api/admin/mcp/backends": {
    backends: [{ ...backend("github"), title: "GitHub" }],
  },
  "GET /api/admin/users": {
    users: [{ id: "u3", email: "a@example.com" }],
    next: null,
  },
};
const grantPost = (calls: Request[]) =>
  calls.find(
    (r) => r.method === "POST" && r.url.endsWith("/mcp/grants"),
  ) as Request;
const dryRunPost = (calls: Request[]) =>
  calls.find((r) => r.url.endsWith("/dry-run")) as Request;
const options = (el: Element | null | undefined) =>
  [...(el?.querySelectorAll("option") ?? [])].map((o) => ({
    value: o.value,
    text: o.textContent,
  }));
async function runTest(c: HTMLElement, backendId: string, tool: string) {
  field(c, "Test as user", "backend").value = backendId;
  field(c, "Test as user", "tool").value = tool;
  await act(async () => button(c, "Test").click());
  return form(c, "Test as user") as HTMLFormElement;
}

it("the subject list offers users and groups", async () => {
  page();
  const c = await at("/admin/mcp");
  const input = field(c, "Add a grant", "subject");
  expect(options(input.list).map((o) => o.value)).toEqual([
    "bea@x.test",
    "cowork_eng",
  ]);
});

it("a typed email outside the list is still sent", async () => {
  const calls = page({
    "POST /api/admin/mcp/grants": () =>
      Response.json({ ...ENG, id: "g7" }, { status: 201 }),
  });
  const c = await at("/admin/mcp");
  field(c, "Add a grant", "subjectType").value = "user";
  field(c, "Add a grant", "subject").value = "zed@x.test";
  await act(async () => button(c, "Add grant").click());
  expect((await grantPost(calls).json()).subject).toBe("zed@x.test");
});

it("backends are listed by title and sent by id", async () => {
  const calls = page({
    ...GITHUB,
    "POST /api/admin/mcp/grants": () =>
      Response.json({ ...ENG, id: "g7" }, { status: 201 }),
  });
  const c = await at("/admin/mcp");
  expect(options(field(c, "Add a grant", "backend"))).toEqual([
    { value: "github", text: "GitHub" },
  ]);
  field(c, "Add a grant", "subject").value = "cowork_eng";
  await act(async () => button(c, "Add grant").click());
  expect((await grantPost(calls).json()).backend).toBe("github");
});

it("the automation is chosen by name and sent by id", async () => {
  const calls = page({
    "POST /api/admin/mcp/policy/dry-run": { decision: "deny", policyIds: [] },
  });
  const c = await at("/admin/mcp");
  const select = field(c, "Test as user", "automationId");
  expect(options(select)).toEqual([
    { value: "", text: "None" },
    { value: "a1", text: "Nightly digest" },
  ]);
  field(c, "Test as user", "clientKind").value = "automation";
  select.value = "a1";
  await runTest(c, "context7", "resolve-library-id");
  expect((await dryRunPost(calls).json()).automationId).toBe("a1");
});

it("the grant body's shape is unchanged", async () => {
  const calls = page({
    "POST /api/admin/mcp/grants": () =>
      Response.json({ ...ENG, id: "g7" }, { status: 201 }),
  });
  const c = await at("/admin/mcp");
  field(c, "Add a grant", "subject").value = "cowork_eng";
  field(c, "Add a grant", "backend").value = "context7";
  field(c, "Add a grant", "tool").value = "query-docs";
  await act(async () => button(c, "Add grant").click());
  expect(await grantPost(calls).json()).toEqual({
    subjectType: "group",
    subject: "cowork_eng",
    backend: "context7",
    tool: "query-docs",
    effect: "permit",
    actions: ["call"],
    conditions: {},
  });
});

it("an allow reads as a sentence", async () => {
  page({
    ...GITHUB,
    "POST /api/admin/mcp/policy/dry-run": {
      decision: "allow",
      policyIds: ["grant-g1"],
    },
  });
  const c = await at("/admin/mcp");
  const f = await runTest(c, "github", "create_issue");
  expect(f.querySelector("output")?.textContent).toBe(
    "Allowed for a@example.com on GitHub / create_issue",
  );
  expect([...f.querySelectorAll(".hint")].at(-1)?.textContent).toContain(
    "grant-g1",
  );
});

it("a deny reads as a sentence", async () => {
  page({
    ...GITHUB,
    "POST /api/admin/mcp/policy/dry-run": { decision: "deny", policyIds: [] },
  });
  const c = await at("/admin/mcp");
  const f = await runTest(c, "github", "create_issue");
  expect(f.querySelector("output")?.textContent).toBe(
    "Denied for a@example.com on GitHub / create_issue",
  );
  expect([...f.querySelectorAll(".hint")].at(-1)?.textContent).toBe(
    "Decision deny; policies none",
  );
});

it("a composite tool reads without a backend", async () => {
  page({
    ...GITHUB,
    "POST /api/admin/mcp/policy/dry-run": {
      decision: "allow",
      policyIds: ["builtin-composite"],
    },
  });
  const c = await at("/admin/mcp");
  const f = await runTest(c, "", "search_capabilities");
  expect(f.querySelector("output")?.textContent).toBe(
    "Allowed for a@example.com on search_capabilities",
  );
});

it("automations off leaves the form usable", async () => {
  const calls = page({
    "GET /api/admin/automations": () =>
      refuse(503, "automations_not_configured"),
    "GET /api/admin/groups": () => refuse(502, "pocket_id_unavailable"),
    "POST /api/admin/mcp/grants": () =>
      Response.json({ ...ENG, id: "g7" }, { status: 201 }),
  });
  const c = await at("/admin/mcp");
  expect(alertText(c)).toEqual([]);
  expect(options(field(c, "Test as user", "automationId"))).toEqual([
    { value: "", text: "None" },
  ]);
  expect(
    options(field(c, "Add a grant", "subject").list).map((o) => o.value),
  ).toEqual(["bea@x.test"]);
  field(c, "Add a grant", "subject").value = "cowork_eng";
  await act(async () => button(c, "Add grant").click());
  expect(grantPost(calls)).toBeDefined();
  expect(statusText(c)).toContain("Grant added. Publish to apply it.");
});

it("the grants table shows a backend's title", async () => {
  page({
    ...GITHUB,
    "GET /api/admin/mcp/grants": { grants: [{ ...ENG, backend: "github" }] },
  });
  const c = await at("/admin/mcp");
  const cells = [...row(c, "cowork_eng").querySelectorAll("td")];
  expect(cells[1]?.textContent).toBe("GitHub");
  expect(button(c, "Delete cowork_eng on GitHub (all tools)")).toBeInstanceOf(
    HTMLButtonElement,
  );
});

it("a form check failure clears the earlier notice", async () => {
  page({
    "POST /api/admin/mcp/grants": () =>
      Response.json({ ...ENG, id: "g7" }, { status: 201 }),
  });
  const c = await at("/admin/mcp");
  field(c, "Add a grant", "subject").value = "cowork_eng";
  await act(async () => button(c, "Add grant").click());
  expect(statusText(c)).toContain("Grant added. Publish to apply it.");
  await act(async () => button(c, "Add grant").click());
  expect(alertText(c)).toEqual(["Name the user or group."]);
  expect(statusText(c)).not.toContain("Grant added. Publish to apply it.");
});

it("a test check failure clears the earlier result", async () => {
  page({
    ...GITHUB,
    "POST /api/admin/mcp/policy/dry-run": { decision: "allow", policyIds: [] },
  });
  const c = await at("/admin/mcp");
  const f = await runTest(c, "github", "create_issue");
  expect(f.querySelector("output")).not.toBeNull();
  await runTest(c, "", "create_issue");
  expect(alertText(f)).toHaveLength(1);
  expect(f.querySelector("output")).toBeNull();
});
