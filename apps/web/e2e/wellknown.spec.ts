import { E2E_ADMIN, E2E_MEMBER } from "@open-cowork/server/testing/e2e";
import { expect, test } from "@playwright/test";
import {
  ADMIN_URL,
  adminApi,
  DEFAULT_BUDGET,
  PUBLIC_URL,
  signIn,
} from "./fixtures";

test("save draft, publish, then GET /api/opencode/config with the user's key returns it with mcp.tools", async ({
  browser,
  request,
}) => {
  const admin = await (await browser.newContext()).newPage();
  await signIn(admin, ADMIN_URL, E2E_ADMIN, "/admin/org-config");
  // Idempotent, so this spec does not depend on admin.spec.ts running first.
  await adminApi(admin, "PUT", "/api/admin/budgets/default", DEFAULT_BUDGET);
  const { version } = (await adminApi(
    admin,
    "POST",
    "/api/admin/org-config/versions",
    { config: { share: "manual", autoupdate: "notify" } },
  )) as { version: number };
  await adminApi(
    admin,
    "POST",
    `/api/admin/org-config/versions/${version}/publish`,
    {},
  );

  const member = await (await browser.newContext()).newPage();
  await signIn(member, PUBLIC_URL, E2E_MEMBER, "/cli");
  await member.getByRole("button", { name: "Reveal" }).click();
  const shown = member.locator("#key");
  await expect(shown).toHaveText(/^ocw_k_/);
  const key = (await shown.textContent()) ?? "";

  // OpenCode's own path: the discovery document's header, with {env:TOKEN} set to the key file's contents.
  const discovery = await (
    await request.get(`${PUBLIC_URL}/.well-known/opencode`)
  ).json();
  expect(discovery.auth.env).toBe("TOKEN");
  expect(discovery.remote_config).toEqual({
    url: `${PUBLIC_URL}/api/opencode/config`,
    headers: { authorization: "Bearer {env:TOKEN}" },
  });
  const r = await request.get(discovery.remote_config.url, {
    headers: {
      authorization: discovery.remote_config.headers.authorization.replace(
        "{env:TOKEN}",
        key,
      ),
    },
  });
  expect(r.status()).toBe(200);
  const config = await r.json();
  expect(config).toMatchObject({
    share: "manual",
    autoupdate: "notify",
    provider: { "ocw-llms": { models: { "claude-sonnet-5-5": {} } } },
    mcp: {
      tools: {
        type: "remote",
        url: `${PUBLIC_URL}/mcp/agent/connections/tools`,
        headers: { Authorization: expect.stringMatching(/^Bearer ocw_m_/) },
      },
    },
  });
});
