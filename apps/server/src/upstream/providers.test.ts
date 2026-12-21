import type { Config } from "@open-cowork/core";
import { beforeEach, expect, test } from "vitest";
import { forEachServerEngine } from "../testing/kit.js";
import { buildAuthorizeUrl } from "./oauth-client.js";
import {
  audienceFor,
  CANVA_SCOPES,
  checkScopeOverride,
  loadProvider,
  missingScopes,
  PROVIDER_CATALOGUE,
  type ProviderId,
  providerFromAudience,
  redirectUriFor,
  seedProviders,
} from "./providers.js";

const TENANT = "0b6f3c1e-2a4d-4c8e-9f10-1234567890ab";
const IDS: ProviderId[] = [
  "github",
  "google",
  "microsoft",
  "slack",
  "atlassian",
  "notion",
  "linear",
  "canva",
  "airtable",
  "miro",
  "monday",
  "hubspot",
  "asana",
  "box",
  "zoom",
  "dropbox",
];
const CANVA_SIXTEEN =
  "profile:read design:meta:read design:content:write design:content:read folder:read folder:write brandtemplate:content:read brandtemplate:meta:read brandtemplate:content:write comment:write comment:read asset:read asset:write brandkit:read help:answers:read help:answers:write".split(
    " ",
  );

forEachServerEngine("upstream provider catalogue", ({ db, config }) => {
  const withTenant = (): Config => ({
    ...config,
    upstream: {
      microsoft: { tenantId: TENANT, clientId: "ms", clientSecret: "s" },
    },
  });
  const row = (id: ProviderId) =>
    db.kysely
      .selectFrom("app.upstream_providers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();

  beforeEach(async () => {
    await db.kysely.deleteFrom("app.upstream_providers").execute();
  });

  test("seed_inserts_every_provider_disabled", async () => {
    await seedProviders(db, config);
    const rows = await db.kysely
      .selectFrom("app.upstream_providers")
      .select(["id", "enabled", "kind"])
      .orderBy("id")
      .execute();
    expect(rows.map((r) => r.id)).toEqual([...IDS].sort());
    expect(rows.every((r) => r.enabled === false)).toBe(true);
    expect(
      rows
        .filter((r) => r.kind === "mcp_dcr")
        .map((r) => r.id)
        .sort(),
    ).toEqual(["airtable", "atlassian", "linear", "miro", "monday", "notion"]);
  });

  test("seed_preserves_enabled_and_dcr_columns_on_rerun", async () => {
    await seedProviders(db, config);
    await db.kysely
      .updateTable("app.upstream_providers")
      .set({
        enabled: true,
        dcr_client_id: "client-1",
        allow_automations_default: true,
        scopes: ["custom"],
      })
      .where("id", "=", "linear")
      .execute();
    await seedProviders(db, config);
    const r = await row("linear");
    expect(r).toMatchObject({
      enabled: true,
      dcr_client_id: "client-1",
      allow_automations_default: true,
    });
    expect(r.scopes).toEqual(["read", "write"]);
  });

  test("audience_round_trips_and_rejects_unknown", () => {
    for (const id of IDS)
      expect(providerFromAudience(audienceFor(id))).toBe(id);
    expect(audienceFor("github")).toBe("urn:open-cowork:upstream:github");
    expect(providerFromAudience("urn:open-cowork:upstream:jira")).toBeNull();
    expect(providerFromAudience("github")).toBeNull();
  });

  test("redirect_uri_has_no_double_slash", () => {
    expect(redirectUriFor("https://cowork.example.test/", "slack")).toBe(
      "https://cowork.example.test/oauth/upstream/callback/slack",
    );
    expect(redirectUriFor("https://cowork.example.test", "github")).toBe(
      "https://cowork.example.test/oauth/upstream/callback/github",
    );
  });

  test("google_extra_params_are_offline_consent_and_account_choice", async () => {
    await seedProviders(db, config);
    const r = await row("google");
    expect(r.extra_auth_params).toEqual({
      access_type: "offline",
      prompt: "consent select_account",
    });
    expect(r.vmcp_backends).toEqual([
      "google-gmail",
      "google-drive",
      "google-calendar",
      "google-docs",
      "google-sheets",
    ]);
    for (const scope of ["gmail.readonly", "drive"])
      expect(r.scopes).toContain(`https://www.googleapis.com/auth/${scope}`);
    expect(r.issuer).toBe("https://accounts.google.com");
  });

  test("slack_row_has_pkce_off_and_no_window", async () => {
    await seedProviders(db, config);
    const r = await row("slack");
    expect(r.pkce).toBe(false);
    expect(r.refresh_window_days).toBeNull();
    expect(r.scopes).toContain("chat:write");
    expect(r.authorize_url).toBe("https://slack.com/oauth/v2_user/authorize");
  });

  test("microsoft_seed_substitutes_tenant_and_issuer", async () => {
    await seedProviders(db, withTenant());
    const r = await row("microsoft");
    expect(r.authorize_url).toBe(
      `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/authorize`,
    );
    expect(r.token_url).toBe(
      `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`,
    );
    expect(r.issuer).toBe(`https://login.microsoftonline.com/${TENANT}/v2.0`);
    expect(r.scopes).toContain("profile");
    expect(r.extra_auth_params).toEqual({ prompt: "select_account" });
  });

  test("atlassian_scopes_are_the_nine_and_no_rovo", async () => {
    await seedProviders(db, config);
    const r = await row("atlassian");
    expect(r.scopes).toHaveLength(9);
    for (const bad of ["search:rovo:agent-interface", "read:all:twg"])
      expect(r.scopes).not.toContain(bad);
    expect(
      r.scopes.some((s) => s.startsWith("delete:") || s.startsWith("manage:")),
    ).toBe(false);
    expect(r.mcp_resource_url).toBe("https://mcp.atlassian.com/v2/mcp");
  });

  test("notion_has_a_fixed_180_day_cap", async () => {
    await seedProviders(db, config);
    const r = await row("notion");
    expect(r.refresh_max_days).toBe(180);
    expect(r.refresh_window_days).toBeNull();
    expect(PROVIDER_CATALOGUE.linear.refreshWindowDays).toBe(25);
  });

  const override = (id: ProviderId, scopes: string[], base: string[]) =>
    db.kysely
      .updateTable("app.upstream_providers")
      .set({ scopes_override: scopes, scopes_override_base: base })
      .where("id", "=", id)
      .execute();

  test("seed_keeps_an_override_across_restarts", async () => {
    await seedProviders(db, config);
    await override("slack", ["chat:write"], PROVIDER_CATALOGUE.slack.scopes);
    await seedProviders(db, config);
    const r = await row("slack");
    expect(r.scopes_override).toEqual(["chat:write"]);
    expect(r.scopes_override_base).toEqual(PROVIDER_CATALOGUE.slack.scopes);
  });

  test("seed_still_updates_the_default_under_an_override", async () => {
    await seedProviders(db, config);
    await override("slack", ["chat:write"], ["old"]);
    await db.kysely
      .updateTable("app.upstream_providers")
      .set({ scopes: ["old"] })
      .where("id", "=", "slack")
      .execute();
    await seedProviders(db, config);
    const r = await row("slack");
    expect(r.scopes).toEqual(PROVIDER_CATALOGUE.slack.scopes);
    expect(r.scopes_override).toEqual(["chat:write"]);
  });

  test("authorize_uses_the_effective_scopes", async () => {
    const cfg = withTenant();
    await seedProviders(db, cfg);
    const authorize = async () =>
      buildAuthorizeUrl(await loadProvider(db, cfg, "microsoft"), {
        state: "st",
        codeChallenge: "ch",
        redirectUri: "https://cowork.example.test/cb",
      }).searchParams.get("scope");
    expect(await authorize()).toContain("Mail.Send");
    await override(
      "microsoft",
      ["openid", "profile", "offline_access", "Mail.Read"],
      PROVIDER_CATALOGUE.microsoft.scopes,
    );
    expect(await authorize()).toBe("openid profile offline_access Mail.Read");
  });
});

test("canva_is_a_static_provider_on_the_connect_mcp", () => {
  expect(PROVIDER_CATALOGUE.canva).toMatchObject({
    kind: "static",
    displayUrl: "https://api.canva.com/connect/v1/mcp",
    mcpResourceUrl: null,
    issuer: "https://www.canva.com",
    authorizeUrl: "https://www.canva.com/api/oauth/authorize",
    tokenUrl: "https://api.canva.com/auth/v1/oauth/token",
    revokeUrl: "https://api.canva.com/rest/v1/oauth/revoke",
    tokenAuthMethod: "client_secret_post",
    pkce: true,
    refreshWindowDays: null,
    refreshMaxDays: null,
    vmcpBackends: ["canva"],
  });
});

test("canva_requests_the_sixteen_resource_scopes", () => {
  expect(CANVA_SCOPES).toEqual(CANVA_SIXTEEN);
  expect(PROVIDER_CATALOGUE.canva.scopes).toEqual(CANVA_SIXTEEN);
});

test("canva_scope_override_stays_within_its_scopes", () => {
  expect(checkScopeOverride("canva", ["design:meta:read"])).toBeNull();
  expect(
    checkScopeOverride("canva", ["design:meta:read", "files.permanent_delete"])
      ?.error,
  ).toBe("scope_forbidden");
  expect(checkScopeOverride("canva", [])?.error).toBe("scope_required");
});

test("airtable_miro_and_monday_catalogue_values", () => {
  expect(PROVIDER_CATALOGUE.airtable).toMatchObject({
    kind: "mcp_dcr",
    mcpResourceUrl: "https://mcp.airtable.com",
    displayUrl: "https://mcp.airtable.com/mcp",
    vmcpBackends: ["airtable"],
    scopes: [
      "data.records:read",
      "data.records:write",
      "schema.bases:read",
      "schema.bases:write",
      "data.recordComments:read",
      "data.recordComments:write",
      "workspacesAndBases:read",
    ],
  });
  expect(PROVIDER_CATALOGUE.miro).toMatchObject({
    kind: "mcp_dcr",
    mcpResourceUrl: "https://mcp.miro.com/",
    displayUrl: "https://mcp.miro.com/",
    vmcpBackends: ["miro"],
    scopes: ["boards:read", "boards:write"],
  });
  expect(PROVIDER_CATALOGUE.monday).toMatchObject({
    kind: "mcp_dcr",
    displayName: "monday.com",
    mcpResourceUrl: "https://mcp.monday.com/mcp",
    displayUrl: "https://mcp.monday.com/mcp",
    vmcpBackends: ["monday"],
    scopes: [],
  });
});

test("airtable_window_is_sixty_days", () => {
  expect(PROVIDER_CATALOGUE.airtable.refreshWindowDays).toBe(60);
  expect(PROVIDER_CATALOGUE.miro.refreshWindowDays).toBeNull();
  expect(PROVIDER_CATALOGUE.monday.refreshWindowDays).toBeNull();
  for (const id of ["airtable", "miro", "monday"] as const)
    expect(PROVIDER_CATALOGUE[id].refreshMaxDays).toBeNull();
});

test.each([
  [
    "hubspot",
    {
      displayName: "HubSpot",
      displayUrl: "https://mcp.hubspot.com",
      authorizeUrl: "https://mcp.hubspot.com/oauth/authorize/user",
      tokenUrl: "https://mcp.hubspot.com/oauth/v3/token",
      revokeUrl: null,
      issuer: "https://mcp.hubspot.com",
      tokenAuthMethod: "client_secret_post",
      scopes: [],
      refreshWindowDays: null,
    },
  ],
  [
    "asana",
    {
      displayName: "Asana",
      displayUrl: "https://mcp.asana.com/v2/mcp",
      authorizeUrl: "https://app.asana.com/-/oauth_authorize",
      tokenUrl: "https://app.asana.com/-/oauth_token",
      revokeUrl: "https://app.asana.com/-/oauth_revoke",
      issuer: "https://app.asana.com",
      tokenAuthMethod: "client_secret_post",
      scopes: ["default"],
      refreshWindowDays: null,
    },
  ],
  [
    "box",
    {
      displayName: "Box",
      displayUrl: "https://mcp.box.com",
      authorizeUrl: "https://account.box.com/api/oauth2/authorize",
      tokenUrl: "https://api.box.com/oauth2/token",
      revokeUrl: "https://api.box.com/oauth2/revoke",
      issuer: "https://api.box.com",
      tokenAuthMethod: "client_secret_post",
      scopes: ["root_readwrite", "ai.readwrite"],
      refreshWindowDays: 60,
    },
  ],
  [
    "zoom",
    {
      displayName: "Zoom",
      displayUrl: "https://mcp.zoom.us/mcp/zoom/streamable",
      authorizeUrl: "https://zoom.us/oauth/authorize",
      tokenUrl: "https://zoom.us/oauth/token",
      revokeUrl: "https://zoom.us/oauth/revoke",
      issuer: "https://zoom.us",
      tokenAuthMethod: "client_secret_basic",
      scopes:
        "meeting:read:search meeting:read:assets cloud_recording:read:list_user_recordings cloud_recording:read:content my_notes:read:content hub:read:content docs:read:export docs:read:list_file_collaborators agentic_search:read:search workflow:read:definition workflow:read:list_definitions meeting:write:meeting meeting:update:meeting hub:write:content docs:write:import".split(
          " ",
        ),
      refreshWindowDays: 90,
    },
  ],
  [
    "dropbox",
    {
      displayName: "Dropbox",
      displayUrl: "https://mcp.dropbox.com/mcp",
      authorizeUrl: "https://www.dropbox.com/oauth2/authorize",
      tokenUrl: "https://api.dropboxapi.com/oauth2/token",
      revokeUrl: "https://api.dropboxapi.com/2/auth/token/revoke",
      issuer: "https://www.dropbox.com",
      tokenAuthMethod: "client_secret_post",
      extraAuthParams: { token_access_type: "offline" },
      refreshWindowDays: null,
    },
  ],
] as const)("static_connectors_use_their_measured_endpoints %s", (id, row) => {
  expect(PROVIDER_CATALOGUE[id]).toMatchObject({
    kind: "static",
    mcpResourceUrl: null,
    vmcpBackends: [id],
    pkce: true,
    refreshMaxDays: null,
    ...row,
  });
});

test("zoom_never_requests_destructive_scopes", () => {
  for (const s of [
    "meeting:delete:meeting",
    "meeting:update:in_meeting_controls",
    "workflow:write:definition",
    "docs:write:collaborator",
    "docs:update:collaborator",
    "docs:delete:collaborator",
    "agentic_search:read:ask",
  ]) {
    expect(PROVIDER_CATALOGUE.zoom.scopes).not.toContain(s);
    expect(checkScopeOverride("zoom", [s])?.error).toBe("scope_forbidden");
  }
});

test.each([
  ["hubspot", ["x"], "scopes_not_editable"],
  ["asana", ["default"], "scopes_not_editable"],
  ["box", ["root_readwrite"], "scopes_not_editable"],
  ["zoom", ["meeting:read:search", "user:read:user"], "scope_forbidden"],
  [
    "dropbox",
    ["files.content.read", "files.permanent_delete"],
    "scope_forbidden",
  ],
  ["dropbox", ["files.metadata.write"], "scope_forbidden"],
  ["github", null, "scopes_not_editable"],
  ["github", ["offline_access"], "scopes_not_editable"],
  ["notion", ["read"], "scopes_not_editable"],
  ["linear", null, "scopes_not_editable"],
  ["monday", ["x"], "scopes_not_editable"],
  ["airtable", ["data.records:read", "webhook:manage"], "scope_forbidden"],
  ["miro", ["boards:read", "team:read"], "scope_forbidden"],
  ["atlassian", ["offline_access", "delete:jira"], "scope_forbidden"],
  [
    "atlassian",
    ["offline_access", "search:rovo:agent-interface"],
    "scope_forbidden",
  ],
  ["slack", ["chat:*"], "scope_forbidden"],
  [
    "microsoft",
    [
      "openid",
      "profile",
      "offline_access",
      "https://graph.microsoft.com/.default",
    ],
    "scope_forbidden",
  ],
  [
    "microsoft",
    ["openid", "profile", "offline_access", ".default"],
    "scope_forbidden",
  ],
  [
    "microsoft",
    [
      "openid",
      "profile",
      "offline_access",
      "https://graph.microsoft.com/.default Mail.Read",
    ],
    "scope_forbidden",
  ],
  [
    "microsoft",
    [
      "openid",
      "profile",
      "offline_access",
      "https://graph.microsoft.com/.DEFAULT",
    ],
    "scope_forbidden",
  ],
  [
    "microsoft",
    ["openid", "profile", "offline_access", "Mail.Read "],
    "scope_forbidden",
  ],
  ["slack", ["chat:write,files:write"], "scope_forbidden"],
  ["slack", [], "scope_required"],
  ["microsoft", ["openid", "offline_access", "Mail.Read"], "scope_required"],
  ["microsoft", ["openid", "profile", "Mail.Read"], "scope_required"],
  [
    "google",
    ["openid", "https://www.googleapis.com/auth/drive.readonly"],
    "scope_required",
  ],
  ["google", ["email"], "scope_required"],
  ["atlassian", ["read:me"], "scope_required"],
] as const)("check_scope_override %s %j is %s", (id, scopes, error) => {
  const r = checkScopeOverride(id, scopes === null ? null : [...scopes]);
  expect(r?.error).toBe(error);
});

test("check_scope_override_names_the_scope", () => {
  expect(
    checkScopeOverride("atlassian", ["offline_access", "manage:jira"]),
  ).toEqual({
    error: "scope_forbidden",
    message: expect.stringContaining("manage:jira"),
  });
  expect(checkScopeOverride("google", ["openid"])?.message).toContain("email");
});

test.each([
  ["slack", null],
  ["slack", ["chat:write"]],
  ["google", ["openid", "email"]],
  ["microsoft", ["openid", "profile", "offline_access"]],
  ["atlassian", ["offline_access", "read:jira:agent-interface"]],
  ["airtable", ["data.records:read"]],
  ["miro", ["boards:read"]],
  ["zoom", ["meeting:read:search"]],
  ["dropbox", ["files.content.read"]],
] as const)("check_scope_override %s %j passes", (id, scopes) => {
  expect(
    checkScopeOverride(id, scopes === null ? null : [...scopes]),
  ).toBeNull();
});

test.each([
  ["nothing new", ["read", "write"], ["read", "write"], []],
  ["a widened scope", ["read", "write", "admin"], ["read", "write"], ["admin"]],
  ["a narrowed list", ["read"], ["read", "write"], []],
  ["a row from before 0013", ["read", "admin"], null, []],
  ["no scopes at all", [], [], []],
] as const)("missingScopes: %s", (_name, effective, requested, missing) => {
  expect(
    missingScopes([...effective], requested === null ? null : [...requested]),
  ).toEqual(missing);
});
