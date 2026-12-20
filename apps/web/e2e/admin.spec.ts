import {
  E2E_ADMIN,
  E2E_EXTRA_GROUP,
  E2E_MEMBER,
} from "@open-cowork/server/testing/e2e";
import { expect, type Page, test } from "@playwright/test";
import {
  ADMIN_URL,
  adminApi,
  DEFAULT_BUDGET,
  expectAccessible,
  PUBLIC_URL,
  signIn,
} from "./fixtures";

const NAV = [
  "Users & Groups",
  "Model keys & Budgets",
  "Usage",
  "Requests",
  "MCP Grants",
  "Upstream connections",
  "Workspaces",
  "Automations",
  "Org config",
  "Audit",
];

/** Opens a portal page and waits for `ready` before the caller scans it. */
async function open(page: Page, path: string, ready: string | RegExp) {
  await page.goto(`${ADMIN_URL}${path}`);
  await expect(page.getByText(ready).first()).toBeVisible();
}

// The first test in this file, so the server has no default budget, grants or org config versions yet.
test("admin signs in, sees ten nav items, every page passes axe", async ({
  page,
}) => {
  await signIn(page, ADMIN_URL, E2E_ADMIN, "/admin/users");
  await expect(
    page.getByRole("navigation", { name: "Main" }).getByRole("link"),
  ).toHaveText(NAV);

  // Users & Groups: the synced directory, then a search that matches no one.
  await page.getByRole("button", { name: "Sync now" }).click();
  await expect(page.getByRole("status")).toHaveText(
    "Synced 2 users; 0 lost access.",
  );
  await expect(
    page.getByRole("cell", { name: E2E_MEMBER.email, exact: true }),
  ).toBeVisible();
  await expectAccessible(page);
  await page.getByLabel("Search by email or name").fill("no-such-person");
  await page.getByRole("button", { name: "Search" }).click();
  await expect(page.getByText("No users match")).toBeVisible();
  await expectAccessible(page);

  // Model keys & Budgets: models off, then a default budget.
  await open(
    page,
    "/admin/keys",
    "Models are off until a default budget is set",
  );
  await expectAccessible(page);
  await adminApi(page, "PUT", "/api/admin/budgets/default", DEFAULT_BUDGET);
  await open(page, "/admin/keys", "No one holds a model key yet");
  await expect(page.getByLabel("Weekly limit (USD)")).toHaveValue(
    String(DEFAULT_BUDGET.weeklyUsd),
  );
  await expectAccessible(page);

  // Usage: this week, then a range with no usage rows.
  await open(page, "/admin/usage", "Total:");
  await expectAccessible(page);
  await page.getByLabel("From (UTC)").fill("2020-01-01");
  await page.getByLabel("To (UTC)").fill("2020-01-07");
  await page.getByRole("button", { name: "Show" }).click();
  await expect(page.getByText("No usage in this range")).toBeVisible();
  await expectAccessible(page);

  // Requests: none waiting (the e2e fake plugin lists no exhausted key).
  await open(page, "/admin/requests", "No requests are waiting.");
  await expectAccessible(page);

  // MCP Grants: none, then one on the fake cluster's backend.
  await open(page, "/admin/mcp", "No grants yet");
  await expectAccessible(page);
  await adminApi(page, "POST", "/api/admin/mcp/backends/sync", {});
  await adminApi(page, "POST", "/api/admin/mcp/grants", {
    subjectType: "group",
    subject: "cowork_users",
    backend: "docs",
    tool: null,
    effect: "permit",
    actions: ["call"],
  });
  await open(page, "/admin/mcp", "group cowork_users");
  await expectAccessible(page);

  // The e2e server seeds no upstream providers and runs neither workspaces nor automations.
  await open(page, "/admin/upstream", "No upstream providers on this server");
  await expectAccessible(page);
  await open(
    page,
    "/admin/workspaces",
    /^(Workspaces are not enabled|Not enabled on this server)$/,
  );
  await expectAccessible(page);
  await open(page, "/admin/automations", "Not enabled on this server");
  await expectAccessible(page);

  // Org config: no versions (Seed offered), then a draft.
  await open(page, "/admin/org-config", "No versions yet");
  await expect(
    page.getByRole("button", { name: "Seed from the offered models" }),
  ).toBeVisible();
  await expectAccessible(page);
  await adminApi(page, "POST", "/api/admin/org-config/versions", {
    config: { share: "disabled" },
  });
  await page.goto(`${ADMIN_URL}/admin/org-config`);
  await expect(
    page.getByRole("table", { name: "Org config versions" }),
  ).toBeVisible();
  await expectAccessible(page);

  // The ask form, by keyboard, on the fake cluster's backend. Nothing is published, so the editor starts empty.
  const editor = page.locator('textarea[name="config"]');
  await editor.fill("{}");
  const ask = page.getByRole("form", { name: "Ask before these tools" });
  await ask.getByLabel("Backend").selectOption("docs");
  // Longer than a phone is wide, so the scan below also checks that the list wraps.
  const tool = "read_a_page_whose_tool_name_is_wider_than_a_phone";
  await ask.getByLabel("Tool (empty for every tool)").fill(tool);
  await page.keyboard.press("Enter");
  await expect(ask.getByRole("listitem")).toContainText(`tools_docs_${tool}`);
  await expect(editor).toHaveValue(new RegExp(`"tools_docs_${tool}": "ask"`));
  await expectAccessible(page);

  // Audit: the newest-first list, then an action no row has.
  await open(page, "/admin/audit", "org_config.saved");
  await expectAccessible(page);
  await page.getByLabel("Action (exact)").fill("no.such.action");
  await page.getByRole("button", { name: "Show" }).click();
  await expect(page.getByText("No entries match.")).toBeVisible();
  await expectAccessible(page);

  // On a fresh load the first Tab reaches the skip link; then sign out and scan the signed-out page.
  await open(page, "/admin/audit", "org_config.saved");
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("link", { name: "Skip to content" }),
  ).toBeFocused();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText(/^You are signed out/)).toBeFocused();
  await expect(page.getByRole("link", { name: "Sign in" })).toBeVisible();
  await expectAccessible(page);
});

test("non-admin sees the not-admin notice", async ({ page }) => {
  await signIn(page, ADMIN_URL, E2E_MEMBER, "/admin/users");
  await expect(page.getByRole("alert")).toHaveText(
    "You are no longer an admin",
  );
  await expect(page.getByRole("navigation", { name: "Main" })).toHaveCount(0);
});

test("create user then change groups shows rows in Audit", async ({ page }) => {
  const email = "new.person@example.test";
  await signIn(page, ADMIN_URL, E2E_ADMIN, "/admin/users");
  const form = page.getByRole("form", { name: "New user" });
  await form.getByLabel("Email").fill(email);
  await form.getByLabel("First name").fill("New");
  await form.getByRole("button", { name: "Create user" }).click();
  await expect(page.getByRole("status")).toHaveText("User created.");

  await page.getByRole("button", { name: `Edit groups for ${email}` }).click();
  const editor = page.getByRole("form", { name: `Groups for ${email}` });
  await editor.getByLabel(E2E_EXTRA_GROUP).check();
  await editor.getByRole("button", { name: "Save groups" }).click();
  await expect(page.getByRole("status")).toHaveText(
    `Groups saved for ${email}.`,
  );
  await expect(
    page.getByRole("row", { name: new RegExp(email) }),
  ).toContainText(E2E_EXTRA_GROUP);

  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Audit" })
    .click();
  const entries = page.getByRole("list", { name: "Audit entries" });
  for (const action of ["admin.user.created", "admin.user.groups_changed"]) {
    await expect(
      entries.getByText(
        new RegExp(
          `${action.replaceAll(".", "\\.")} · by ${E2E_ADMIN.email} · ${email}`,
        ),
      ),
    ).toBeVisible();
  }
});

test("public host /admin is 404", async ({ request }) => {
  const r = await request.get(`${PUBLIC_URL}/admin/`);
  expect(r.status()).toBe(404);
  expect(await r.json()).toEqual({ error: "not_found" });
});

test("public-origin write to the admin host is 403 bad_origin", async ({
  request,
}) => {
  const r = await request.post(`${ADMIN_URL}/api/admin/sync`, {
    headers: { origin: PUBLIC_URL, "content-type": "application/json" },
    data: {},
  });
  expect(r.status()).toBe(403);
  expect((await r.json()).error).toBe("bad_origin");
});

test("admin host / redirects to /admin/", async ({ request }) => {
  const r = await request.get(`${ADMIN_URL}/`, { maxRedirects: 0 });
  expect(r.status()).toBe(302);
  expect(r.headers().location).toBe("/admin/");
});
