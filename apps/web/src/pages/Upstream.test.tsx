import { act } from "react";
import { afterEach, expect, it } from "vitest";
import {
  alertText,
  at,
  button,
  cleanup,
  confirmWith,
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

const G = (s: string) => `https://www.googleapis.com/auth/${s}`;
const provider = <T extends object>(over: T) => ({
  kind: "static",
  enabled: true,
  allowAutomationsDefault: false,
  scopesOverridden: false,
  defaultChangedSinceOverride: false,
  vmcpBackends: [],
  clientConfigured: true,
  dcrRegisteredAt: null,
  refreshWindowDays: null,
  refreshMaxDays: null,
  scopesEditable: true as boolean,
  allowedScopes: null as string[] | null,
  requiredScopes: [] as string[],
  ...over,
});
const GOOGLE = provider({
  id: "google",
  displayName: "Google Workspace",
  scopes: ["openid", "email", G("gmail.readonly")],
  defaultScopes: ["openid", "email", G("gmail.readonly")],
  requiredScopes: ["openid", "email"],
});
const GITHUB = provider({
  id: "github",
  displayName: "GitHub",
  scopes: [],
  defaultScopes: [],
  scopesEditable: false,
  allowedScopes: [],
});
const LINEAR = provider({
  id: "linear",
  displayName: "Linear",
  kind: "mcp_dcr",
  scopes: ["read", "write"],
  defaultScopes: ["read", "write"],
  scopesEditable: false,
  allowedScopes: [],
});
const SLACK = provider({
  id: "slack",
  displayName: "Slack",
  scopes: ["chat:write", "users:read"],
  defaultScopes: ["chat:write", "users:read"],
});
const conn = (over: Record<string, unknown>) => ({
  id: "c1",
  userId: "u2",
  userEmail: "bea@x.test",
  provider: "linear",
  status: "connected",
  externalAccountLabel: "Acme",
  scopes: ["read", "write"],
  missingScopes: [] as string[],
  allowAutomations: false,
  connectedAt: "2026-12-01T10:00:00.000Z",
  accessExpiresAt: null,
  refreshExpiresAt: null,
  lastUsedAt: null,
  lastError: null,
  ...over,
});
function page(
  providers: unknown[],
  connections: unknown[] = [],
  more: Record<string, unknown> = {},
) {
  return serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/upstream-providers": { providers },
    "GET /api/admin/upstream-connections": { connections },
    ...more,
  });
}

const bodies = (calls: Request[]) =>
  Promise.all(writes(calls).map((r) => r.clone().json()));

async function typeScopes(c: HTMLElement, name: string, value: string) {
  const area = form(c, `Scopes for ${name}`)?.querySelector(
    "textarea",
  ) as HTMLTextAreaElement;
  await act(async () => {
    area.value = value;
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const submit = (c: HTMLElement, name: string) =>
  act(async () => form(c, `Scopes for ${name}`)?.requestSubmit());

it("reconnect_required rows are highlighted and Revoke confirms", async () => {
  const calls = page(
    [LINEAR],
    [conn({ status: "reconnect_required", lastError: "scopes_changed" })],
    {
      "DELETE /api/admin/upstream-connections/c1": noContent,
    },
  );
  const confirm = confirmWith(false);
  const c = await at("/admin/upstream");
  expect(
    calls.some((x) => new URL(x.url).pathname === "/api/admin/users"),
  ).toBe(false);
  const r = row(c, "bea@x.test");
  expect(r.querySelector(".error")?.textContent).toBe("Reconnect required");
  expect(r.textContent).toContain("scopes_changed");

  const revoke = button(c, "Revoke Linear for bea@x.test");
  await act(async () => revoke.click());
  expect(confirm).toHaveBeenCalledWith(
    expect.stringContaining("must connect again"),
  );
  expect(writes(calls)).toEqual([]);

  confirm.mockReturnValue(true);
  await act(async () => revoke.click());
  expect(
    writes(calls).map((x) => `${x.method} ${new URL(x.url).pathname}`),
  ).toEqual(["DELETE /api/admin/upstream-connections/c1"]);
  expect(statusText(c)).toContain("Revoked Linear for bea@x.test.");
});

it("an empty providers list shows No upstream providers", async () => {
  page([]);
  const c = await at("/admin/upstream");
  expect(c.textContent).toContain("No upstream providers on this server");
  expect(c.querySelector("table")).toBeNull();
});

it("a provider that is off shows Off and enables", async () => {
  const calls = page([{ ...LINEAR, enabled: false }], [], {
    "PATCH /api/admin/upstream-providers/linear": LINEAR,
  });
  const c = await at("/admin/upstream");
  expect(row(c, "Linear").textContent).toContain("Off");
  await act(async () => button(c, "Enable Linear").click());
  expect(await bodies(calls)).toEqual([{ enabled: true }]);
  expect(statusText(c)).toContain("Linear enabled.");
});

it("turning a provider off asks first, and a decline sends nothing", async () => {
  const calls = page([LINEAR], [], {
    "PATCH /api/admin/upstream-providers/linear": LINEAR,
  });
  const confirm = confirmWith(false);
  const c = await at("/admin/upstream");
  await act(async () => button(c, "Turn off Linear").click());
  expect(confirm).toHaveBeenCalledOnce();
  expect(confirm.mock.calls[0]?.[0]).toContain("Turn off Linear?");
  expect(writes(calls)).toEqual([]);
});

it("confirming Turn off sends enabled false", async () => {
  const calls = page([LINEAR], [], {
    "PATCH /api/admin/upstream-providers/linear": { ...LINEAR, enabled: false },
  });
  const confirm = confirmWith(true);
  const c = await at("/admin/upstream");
  await act(async () => button(c, "Turn off Linear").click());
  expect(confirm.mock.calls[0]?.[0]).toContain("until it is enabled again");
  expect(await bodies(calls)).toEqual([{ enabled: false }]);
  expect(statusText(c)).toContain("Linear turned off.");
});

it("turning a provider on does not ask", async () => {
  const calls = page([{ ...LINEAR, enabled: false }], [], {
    "PATCH /api/admin/upstream-providers/linear": LINEAR,
  });
  const confirm = confirmWith(true);
  const c = await at("/admin/upstream");
  await act(async () => button(c, "Enable Linear").click());
  expect(confirm).not.toHaveBeenCalled();
  expect(writes(calls)).toHaveLength(1);
});

it("scope override saves, resets with null and shows the drift badge", async () => {
  const overridden = {
    ...GOOGLE,
    scopes: ["openid", "email", G("gmail.readonly"), G("drive.readonly")],
    scopesOverridden: true,
    defaultChangedSinceOverride: true,
  };
  const calls = page([overridden], [], {
    "PATCH /api/admin/upstream-providers/google": overridden,
  });
  confirmWith(true);
  const c = await at("/admin/upstream");
  expect(row(c, "Google Workspace").textContent).toContain(
    "Default changed since the override",
  );

  await act(async () =>
    button(c, "Use new default for Google Workspace").click(),
  );
  await act(async () => button(c, "Keep mine for Google Workspace").click());

  const opener = button(c, "Edit scopes for Google Workspace");
  await act(async () => opener.click());
  const heading = form(c, "Scopes for Google Workspace")?.querySelector("h2");
  expect(document.activeElement).toBe(heading);
  await typeScopes(
    c,
    "Google Workspace",
    [
      "openid",
      "email",
      G("gmail.readonly"),
      G("drive.readonly"),
      G("drive.file"),
    ].join("\n"),
  );
  await submit(c, "Google Workspace");
  expect(form(c, "Scopes for Google Workspace")).toBeNull();
  expect(document.activeElement).toBe(
    button(c, "Edit scopes for Google Workspace"),
  );

  await act(async () => button(c, "Edit scopes for Google Workspace").click());
  await act(async () => button(c, "Reset to default").click());

  expect(await bodies(calls)).toEqual([
    { scopes: null },
    { scopes: overridden.scopes },
    {
      scopes: [
        "openid",
        "email",
        G("gmail.readonly"),
        G("drive.readonly"),
        G("drive.file"),
      ],
    },
    { scopes: null },
  ]);
});

it("save confirm names the provider-side step", async () => {
  const calls = page([GOOGLE], [], {
    "PATCH /api/admin/upstream-providers/google": GOOGLE,
  });
  const confirm = confirmWith(false);
  const c = await at("/admin/upstream");
  await act(async () => button(c, "Edit scopes for Google Workspace").click());
  await typeScopes(
    c,
    "Google Workspace",
    `openid email ${G("gmail.readonly")} ${G("calendar.events")}`,
  );
  await submit(c, "Google Workspace");
  const text = confirm.mock.calls[0]?.[0] as string;
  expect(text).toContain(`Added: ${G("calendar.events")}`);
  expect(text).toContain("Google Cloud console");
  expect(text).toContain("every sign-in to Google Workspace fails");
  expect(writes(calls)).toEqual([]);
});

it.each([
  ["canva", "Canva", "Canva needs no change in its Developer Portal"],
  ["other", "Other", "Enable the new scopes on the Other app first. Until"],
])("adding a scope names the step for %s", async (id, name, step) => {
  page([
    provider({
      id,
      displayName: name,
      scopes: ["profile:read"],
      defaultScopes: ["profile:read", "asset:read"],
      allowedScopes: ["profile:read", "asset:read"],
    }),
  ]);
  const confirm = confirmWith(false);
  const c = await at("/admin/upstream");
  await act(async () => button(c, `Edit scopes for ${name}`).click());
  const box = form(c, `Scopes for ${name}`)?.querySelector<HTMLInputElement>(
    'input[value="asset:read"]',
  );
  await act(async () => box?.click());
  await submit(c, name);
  const text = confirm.mock.calls[0]?.[0] as string;
  expect(text).toContain("Added: asset:read");
  expect(text).toContain(step);
  // Only a provider with a step to do can fail until it is done.
  expect(text.includes("Until it is done")).toBe(id !== "canva");
});

it("an empty scope list is refused before any confirm", async () => {
  const calls = page([GOOGLE]);
  const confirm = confirmWith(true);
  const c = await at("/admin/upstream");
  await act(async () => button(c, "Edit scopes for Google Workspace").click());
  await typeScopes(c, "Google Workspace", "  \n ");
  await submit(c, "Google Workspace");
  expect(confirm).not.toHaveBeenCalled();
  expect(alertText(c)).toContain("Enter at least one scope");
  expect(writes(calls)).toEqual([]);
});

it("a server scope refusal shows inline naming the scope", async () => {
  page([GOOGLE], [], {
    "PATCH /api/admin/upstream-providers/google": () =>
      refuse(400, "scope_required", "The scope openid is required for google"),
  });
  confirmWith(true);
  const c = await at("/admin/upstream");
  await act(async () => button(c, "Edit scopes for Google Workspace").click());
  await typeScopes(c, "Google Workspace", `email ${G("gmail.readonly")}`);
  await submit(c, "Google Workspace");
  const editor = form(c, "Scopes for Google Workspace");
  expect(editor?.querySelector('[role="alert"]')?.textContent).toBe(
    "The scope openid is required for google",
  );
});

it("GitHub scopes are not editable", async () => {
  page([GITHUB, LINEAR]);
  const c = await at("/admin/upstream");
  expect(button(c, "Edit scopes for GitHub")).toBeUndefined();
  expect(button(c, "Edit scopes for Linear")).toBeUndefined();
  expect(row(c, "GitHub").textContent).toContain("Not editable");
});

it("a removal offers Require reconnect and sends requireReconnect", async () => {
  const calls = page([SLACK], [], {
    "PATCH /api/admin/upstream-providers/slack": SLACK,
  });
  const confirm = confirmWith(true);
  const c = await at("/admin/upstream");
  await act(async () => button(c, "Edit scopes for Slack").click());
  const editor = () => form(c, "Scopes for Slack") as HTMLFormElement;
  expect(editor().querySelector('[name="requireReconnect"]')).toBeNull();
  await typeScopes(c, "Slack", "chat:write");
  const box = editor().querySelector(
    '[name="requireReconnect"]',
  ) as HTMLInputElement;
  await act(async () => box.click());
  await submit(c, "Slack");
  const text = confirm.mock.calls[0]?.[0] as string;
  expect(text).toContain("Removed: users:read");
  expect(text).toContain("revoking each Slack connection");
  expect(text).toContain("Reconnect required");
  expect(await bodies(calls)).toEqual([
    { scopes: ["chat:write"], requireReconnect: true },
  ]);
});

it("a Slack removal never claims a reconnect drops the removed scope", async () => {
  page([SLACK], [], { "PATCH /api/admin/upstream-providers/slack": SLACK });
  const confirm = confirmWith(true);
  const c = await at("/admin/upstream");
  await act(async () => button(c, "Edit scopes for Slack").click());
  await typeScopes(c, "Slack", "chat:write");
  const editor = form(c, "Scopes for Slack") as HTMLFormElement;
  expect(editor.textContent).not.toContain("no token keeps a removed scope");
  await submit(c, "Slack");
  const text = confirm.mock.calls[0]?.[0] as string;
  expect(text).toContain("revoking each Slack connection");
  expect(text).not.toContain("until each user reconnects");
});

const ATLASSIAN = provider({
  id: "atlassian",
  displayName: "Atlassian",
  kind: "mcp_dcr",
  scopes: ["read:me", "offline_access", "read:jira:agent-interface"],
  defaultScopes: ["read:me", "offline_access", "read:jira:agent-interface"],
  allowedScopes: [
    "read:me",
    "offline_access",
    "read:jira:agent-interface",
    "read:confluence-content.summary",
  ],
  requiredScopes: ["offline_access"],
});

it("Atlassian can only narrow its scopes", async () => {
  const atlassian = ATLASSIAN;
  const calls = page([atlassian], [], {
    "PATCH /api/admin/upstream-providers/atlassian": atlassian,
  });
  confirmWith(true);
  const c = await at("/admin/upstream");
  await act(async () => button(c, "Edit scopes for Atlassian").click());
  const editor = form(c, "Scopes for Atlassian") as HTMLFormElement;
  expect(editor.querySelector("textarea")).toBeNull();
  const boxes = [
    ...editor.querySelectorAll<HTMLInputElement>('input[name="scope"]'),
  ];
  expect(boxes.map((b) => b.value)).toEqual(atlassian.allowedScopes);
  expect(boxes.map((b) => b.disabled)).toEqual([false, true, false, false]);
  expect(boxes[1]?.checked).toBe(true);
  await act(async () => boxes[2]?.click());
  await act(async () => editor.requestSubmit());
  expect(await bodies(calls)).toEqual([
    { scopes: ["read:me", "offline_access"] },
  ]);
});

it("a connection the server reports missing scopes shows Reconnect for new permissions", async () => {
  page(
    [GOOGLE],
    [
      conn({
        provider: "google",
        scopes: GOOGLE.scopes,
        missingScopes: [G("drive.readonly")],
      }),
    ],
  );
  const c = await at("/admin/upstream");
  expect(row(c, "bea@x.test").querySelector(".error")?.textContent).toBe(
    "Reconnect for new permissions",
  );
});

it("a connection the server reports missing nothing shows no reconnect badge", async () => {
  page([GOOGLE], [conn({ provider: "google", scopes: ["openid"] })]);
  const c = await at("/admin/upstream");
  expect(row(c, "bea@x.test").textContent).not.toContain(
    "Reconnect for new permissions",
  );
});

it("register 409 offers Register again with a confirm", async () => {
  let n = 0;
  const calls = page([LINEAR], [], {
    "POST /api/admin/upstream-providers/linear/register": () =>
      n++ === 0 ? refuse(409, "already_registered") : LINEAR,
  });
  const confirm = confirmWith(false);
  const c = await at("/admin/upstream");
  expect(button(c, "Register Linear again")).toBeUndefined();
  await act(async () => button(c, "Register Linear").click());
  const again = button(c, "Register Linear again");
  expect(again).toBeDefined();

  await act(async () => again.click());
  expect(confirm).toHaveBeenCalledWith(
    expect.stringContaining("must reconnect"),
  );
  expect(writes(calls)).toHaveLength(1);

  confirm.mockReturnValue(true);
  await act(async () => button(c, "Register Linear again").click());
  expect(writes(calls).map((x) => new URL(x.url).search)).toEqual([
    "",
    "?force=1",
  ]);
  expect(button(c, "Register Linear again")).toBeUndefined();
});

it("test shows the reachability detail and does not reload", async () => {
  const calls = page([LINEAR], [], {
    "POST /api/admin/upstream-providers/linear/test": {
      ok: false,
      detail: "unreachable (TimeoutError)",
    },
  });
  const c = await at("/admin/upstream");
  const loads = () =>
    calls.filter((x) => x.url.endsWith("/api/admin/upstream-providers")).length;
  const before = loads();
  await act(async () => button(c, "Test Linear").click());
  expect(alertText(c)).toContain(
    "Linear test failed: unreachable (TimeoutError)",
  );
  expect(loads()).toBe(before);
});

it("a failed connections load still shows the providers", async () => {
  page([LINEAR], [], {
    "GET /api/admin/upstream-connections": () => refuse(500, "internal"),
  });
  const c = await at("/admin/upstream");
  expect(row(c, "Linear")).toBeDefined();
  expect(alertText(c).length).toBe(1);
});

it("an unchanged scope list is refused before any confirm", async () => {
  const calls = page([GOOGLE]);
  const confirm = confirmWith(true);
  const c = await at("/admin/upstream");
  await act(async () => button(c, "Edit scopes for Google Workspace").click());
  await submit(c, "Google Workspace");
  expect(confirm).not.toHaveBeenCalled();
  expect(alertText(c)).toContain("No scope changed");
  expect(writes(calls)).toEqual([]);
});

it("Use new default confirms that connections keep removed scopes", async () => {
  const overridden = {
    ...GOOGLE,
    scopes: [...GOOGLE.scopes, G("drive.readonly")],
    scopesOverridden: true,
    defaultChangedSinceOverride: true,
  };
  const calls = page([overridden]);
  const confirm = confirmWith(false);
  const c = await at("/admin/upstream");
  await act(async () =>
    button(c, "Use new default for Google Workspace").click(),
  );
  const text = confirm.mock.calls[0]?.[0] as string;
  expect(text).toContain(`Removed: ${G("drive.readonly")}`);
  expect(text).toContain(
    "Existing connections keep the removed scopes until each user reconnects.",
  );
  expect(writes(calls)).toEqual([]);
});

it("adding an Atlassian scope confirms there is no console step", async () => {
  const calls = page([ATLASSIAN]);
  const confirm = confirmWith(false);
  const c = await at("/admin/upstream");
  await act(async () => button(c, "Edit scopes for Atlassian").click());
  const editor = form(c, "Scopes for Atlassian") as HTMLFormElement;
  const boxes = [
    ...editor.querySelectorAll<HTMLInputElement>('input[name="scope"]'),
  ];
  await act(async () => boxes[3]?.click());
  await act(async () => editor.requestSubmit());
  const text = confirm.mock.calls[0]?.[0] as string;
  expect(text).toContain("Added: read:confluence-content.summary");
  expect(text).toContain(
    "Atlassian registers by DCR, so there is no console step.",
  );
  expect(writes(calls)).toEqual([]);
});
