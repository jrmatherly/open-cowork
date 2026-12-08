import type { Config } from "@open-cowork/core";
import { beforeEach, expect, test } from "vitest";
import { forEachServerEngine } from "../testing/kit.js";
import {
  audienceFor,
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
];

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

  test("seed_inserts_seven_disabled_providers", async () => {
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
    ).toEqual(["atlassian", "linear", "notion"]);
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

  test("google_extra_params_are_offline_and_consent", async () => {
    await seedProviders(db, config);
    const r = await row("google");
    expect(r.extra_auth_params).toEqual({
      access_type: "offline",
      prompt: "consent",
    });
    expect(r.vmcp_backends).toEqual([
      "google-gmail",
      "google-drive",
      "google-calendar",
      "google-docs",
      "google-sheets",
    ]);
    expect(r.scopes).toContain(
      "https://www.googleapis.com/auth/gmail.readonly",
    );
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
});
