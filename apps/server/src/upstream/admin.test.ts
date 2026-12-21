import { beforeAll, beforeEach, expect, test } from "vitest";
import { ADMIN, lastAuditOf, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";
import { fakeAs, providerRow } from "../testing/upstream.js";
import {
  listUpstreamConnections,
  listUpstreamProviders,
  revokeUpstreamConnection,
} from "./admin.js";
import {
  PROVIDER_CATALOGUE,
  PROVIDER_IDS,
  type ProviderId,
  seedProviders,
} from "./providers.js";
import { saveConnection, storeDepsOf } from "./store.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

forEachServerEngine(
  "upstream provider admin",
  ({ db, deps, config, app, idp }) => {
    let admin: string;
    let member: string;
    const as = fakeAs((a) => {
      a.get("/.well-known/oauth-protected-resource/mcp", (c) =>
        c.json({
          resource: "https://mcp.linear.app/mcp",
          authorization_servers: ["https://mcp.linear.app"],
        }),
      );
      a.get("/.well-known/oauth-authorization-server", (c) =>
        c.json({
          issuer: "https://mcp.linear.app",
          authorization_endpoint: "https://mcp.linear.app/authorize",
          token_endpoint: "https://mcp.linear.app/token",
          registration_endpoint: "https://mcp.linear.app/register",
          token_endpoint_auth_methods_supported: ["client_secret_post"],
        }),
      );
      a.post("/register", (c) =>
        c.json(
          {
            client_id: "linear-dcr",
            client_secret: "s",
            client_secret_expires_at: 0,
          },
          201,
        ),
      );
      a.post("/revoke", (c) => c.body(null, 200));
    });

    beforeAll(async () => {
      deps.fetch = as.fetch;
      admin = (await runLogin(app, idp, { host: ADMIN, sub: U1 })).cookie ?? "";
      member =
        (await runLogin(app, idp, { host: ADMIN, sub: U2 })).cookie ?? "";
    });

    beforeEach(async () => {
      await db.kysely.deleteFrom("app.upstream_connections").execute();
      await db.kysely.deleteFrom("app.upstream_providers").execute();
      await seedProviders(db, config);
    });

    const call = (
      method: string,
      path: string,
      body?: unknown,
      cookie = admin,
    ) =>
      request(app, method, path, {
        host: ADMIN,
        cookie,
        ...(method !== "GET" && { body: body ?? {} }),
      });
    const connect = (
      userId: string,
      p: "linear" | "github" | "slack",
      requested: string[] | null = null,
    ) =>
      saveConnection(
        {
          db,
          keyring: config.keyring,
          providers: async () =>
            providerRow(p, { revokeUrl: "https://as.example.test/revoke" }),
          log: () => {},
        },
        userId,
        p,
        {
          accessToken: "secret-access",
          accessExpiresAt: null,
          refreshToken: "secret-refresh",
          refreshExpiresAt: null,
          scopes: ["read"],
          account: { id: "a", label: "Acme" },
        },
        requested,
      );

    test("missing_scopes_are_effective_scopes_never_requested", async () => {
      // Granted ["read"] of the requested ["read", "write"]: the provider's choice, not stale.
      await connect(U1, "linear", ["read", "write"]);
      const missing = async () =>
        (await listUpstreamConnections(db, {}))[0]?.missingScopes;
      expect(await missing()).toEqual([]);
      await db.kysely
        .updateTable("app.upstream_providers")
        .set({ scopes_override: ["read", "write", "admin"] })
        .where("id", "=", "linear")
        .execute();
      expect(await missing()).toEqual(["admin"]);
      // Only a working connection can be "stale"; a dead one needs a reconnect anyway.
      await db.kysely
        .updateTable("app.upstream_connections")
        .set({ status: "reconnect_required" })
        .where("user_id", "=", U1)
        .execute();
      expect(await missing()).toEqual([]);
    });

    test("list_never_includes_token_fields", async () => {
      await connect(U1, "linear");
      const rows = await listUpstreamConnections(db, {});
      expect(rows).toHaveLength(1);
      const keys = Object.keys(rows[0] ?? {});
      expect(
        keys.filter(
          (k) => /token|secret|nonce/i.test(k) && !k.endsWith("ExpiresAt"),
        ),
      ).toEqual([]);
      expect(JSON.stringify(rows)).not.toContain("secret-access");
      expect(rows[0]).toMatchObject({
        userId: U1,
        provider: "linear",
        status: "connected",
        externalAccountLabel: "Acme",
        scopes: ["read"],
        missingScopes: [],
        allowAutomations: false,
      });
      const providers = await listUpstreamProviders(db, config);
      expect(JSON.stringify(providers)).not.toMatch(/secret/i);
      expect(providers.find((p) => p.id === "github")?.clientConfigured).toBe(
        false,
      );
      const rule = (id: ProviderId) => {
        const p = providers.find((x) => x.id === id);
        return [p?.scopesEditable, p?.allowedScopes, p?.requiredScopes];
      };
      expect(rule("github")).toEqual([false, [], []]);
      expect(rule("slack")).toEqual([true, null, []]);
      expect(rule("atlassian")).toEqual([
        true,
        PROVIDER_CATALOGUE.atlassian.scopes,
        ["offline_access"],
      ]);
    });

    test("filter_by_provider", async () => {
      await connect(U1, "linear");
      await connect(U1, "github");
      await connect(U2, "linear");
      expect(
        (await listUpstreamConnections(db, { provider: "github" })).map(
          (r) => r.provider,
        ),
      ).toEqual(["github"]);
      expect(
        (await listUpstreamConnections(db, { userId: U2 })).map(
          (r) => r.userId,
        ),
      ).toEqual([U2]);
    });

    test("revoke_audits_and_sets_revoked", async () => {
      await connect(U1, "linear");
      const [row] = await listUpstreamConnections(db, {});
      await revokeUpstreamConnection(storeDepsOf(deps), row?.id ?? "", U2);
      expect((await listUpstreamConnections(db, {}))[0]?.status).toBe(
        "revoked",
      );
      expect((await lastAuditOf(db, "upstream.revoked"))?.actorSub).toBe(U2);
    });

    test("patch_enable_audits_before_after", async () => {
      const res = await call("PATCH", "/api/admin/upstream-providers/linear", {
        enabled: true,
        allowAutomationsDefault: true,
      });
      expect(res.status).toBe(200);
      expect(await json(res)).toMatchObject({
        id: "linear",
        enabled: true,
        allowAutomationsDefault: true,
        scopes: ["read", "write"],
      });
      const audit = await lastAuditOf(db, "upstream.provider.updated");
      expect(audit).toMatchObject({
        actorSub: U1,
        targetId: "linear",
        before: { enabled: false },
        after: { enabled: true },
      });
      expect(
        (
          await call("PATCH", "/api/admin/upstream-providers/linear", {
            enabled: "yes",
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await call("PATCH", "/api/admin/upstream-providers/jira", {
            enabled: true,
          })
        ).status,
      ).toBe(404);
      const list = await json(
        await call("GET", "/api/admin/upstream-providers"),
      );
      expect(list.providers).toHaveLength(PROVIDER_IDS.length);
    });

    test("register_dcr_conflict_without_force", async () => {
      const first = await call(
        "POST",
        "/api/admin/upstream-providers/linear/register",
      );
      expect(first.status).toBe(200);
      expect(await json(first)).toMatchObject({
        id: "linear",
        clientConfigured: true,
      });
      const again = await call(
        "POST",
        "/api/admin/upstream-providers/linear/register",
      );
      expect(again.status).toBe(409);
      expect(await json(again)).toEqual({ error: "already_registered" });
      expect(
        (await call("POST", "/api/admin/upstream-providers/github/register"))
          .status,
      ).toBe(400);
    });

    test("register_force_marks_connections_reconnect_required", async () => {
      await call("POST", "/api/admin/upstream-providers/linear/register");
      await connect(U1, "linear");
      const res = await call(
        "POST",
        "/api/admin/upstream-providers/linear/register?force=1",
      );
      expect(res.status).toBe(200);
      expect(
        (await listUpstreamConnections(db, { provider: "linear" }))[0]?.status,
      ).toBe("reconnect_required");
      expect(
        (await lastAuditOf(db, "upstream.provider.registered"))?.after,
      ).toMatchObject({ force: true, connectionsReset: 1 });
    });

    test("test_route_checks_metadata_reachability", async () => {
      const ok = await json(
        await call("POST", "/api/admin/upstream-providers/linear/test"),
      );
      expect(ok).toMatchObject({ ok: true });
      const notConfigured = await json(
        await call("POST", "/api/admin/upstream-providers/github/test"),
      );
      expect(notConfigured).toMatchObject({ ok: false });
    });

    const SLACK = PROVIDER_CATALOGUE.slack.scopes;
    const patch = (id: string, body: unknown) =>
      call("PATCH", `/api/admin/upstream-providers/${id}`, body);
    const stored = (id: ProviderId) =>
      db.kysely
        .selectFrom("app.upstream_providers")
        .select(["scopes", "scopes_override", "scopes_override_base"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();

    test("the_admin_view_and_audit_show_effective_scopes", async () => {
      const res = await patch("slack", {
        scopes: ["chat:write", "users:read", "chat:write"],
      });
      expect(res.status).toBe(200);
      expect(await json(res)).toMatchObject({
        scopes: ["chat:write", "users:read"],
        defaultScopes: SLACK,
        scopesOverridden: true,
        defaultChangedSinceOverride: false,
      });
      expect(await stored("slack")).toEqual({
        scopes: SLACK,
        scopes_override: ["chat:write", "users:read"],
        scopes_override_base: SLACK,
      });
      const audit = await lastAuditOf(db, "upstream.provider.updated");
      expect(audit?.before).toEqual({ scopes: SLACK, scopesOverridden: false });
      expect(audit?.after).toEqual({
        scopes: ["chat:write", "users:read"],
        scopesOverridden: true,
      });
      const list = await json(
        await call("GET", "/api/admin/upstream-providers"),
      );
      expect(
        list.providers.find((p: { id: string }) => p.id === "slack").scopes,
      ).toEqual(["chat:write", "users:read"]);
    });

    test("null_resets_to_the_default", async () => {
      await patch("slack", { scopes: ["chat:write"] });
      const res = await patch("slack", { scopes: null });
      expect(res.status).toBe(200);
      expect(await json(res)).toMatchObject({
        scopes: SLACK,
        scopesOverridden: false,
      });
      expect(await stored("slack")).toMatchObject({
        scopes_override: null,
        scopes_override_base: null,
      });
      expect(
        (await lastAuditOf(db, "upstream.provider.updated"))?.after,
      ).toEqual({ scopes: SLACK, scopesOverridden: false });
    });

    test("an_override_equal_to_the_default_stores_null", async () => {
      await patch("slack", { scopes: ["chat:write"] });
      const res = await patch("slack", { scopes: [...SLACK].reverse() });
      expect(res.status).toBe(200);
      expect(await stored("slack")).toMatchObject({
        scopes_override: null,
        scopes_override_base: null,
      });
      expect((await json(res)).scopesOverridden).toBe(false);
    });

    test("drift_is_reported_when_the_default_changes", async () => {
      await patch("slack", { scopes: ["chat:write"] });
      await db.kysely
        .updateTable("app.upstream_providers")
        .set({ scopes: [...SLACK, "bookmarks:read"] })
        .where("id", "=", "slack")
        .execute();
      const view = (await listUpstreamProviders(db, config)).find(
        (p) => p.id === "slack",
      );
      expect(view).toMatchObject({
        scopes: ["chat:write"],
        scopesOverridden: true,
        defaultChangedSinceOverride: true,
      });
      // "Keep mine" re-sends the override, which re-bases it.
      await patch("slack", { scopes: ["chat:write"] });
      expect(
        (await listUpstreamProviders(db, config)).find((p) => p.id === "slack")
          ?.defaultChangedSinceOverride,
      ).toBe(false);
    });

    test("require_reconnect_marks_connected_rows_and_audits_the_count", async () => {
      await connect(U1, "slack");
      await connect(U2, "slack");
      await connect(U1, "linear");
      await db.kysely
        .updateTable("app.upstream_connections")
        .set({ status: "revoked" })
        .where("provider", "=", "slack")
        .where("user_id", "=", U2)
        .execute();
      const res = await patch("slack", {
        scopes: ["chat:write"],
        requireReconnect: true,
      });
      expect(res.status).toBe(200);
      const rows = await listUpstreamConnections(db, {});
      expect(
        rows
          .filter((r) => r.provider === "slack")
          .map((r) => [r.userId, r.status, r.lastError]),
      ).toEqual([
        [U1, "reconnect_required", "scopes_changed"],
        [U2, "revoked", null],
      ]);
      expect(rows.find((r) => r.provider === "linear")?.status).toBe(
        "connected",
      );
      expect(
        (await lastAuditOf(db, "upstream.provider.updated"))?.after,
      ).toEqual({
        scopes: ["chat:write"],
        scopesOverridden: true,
        connectionsReset: 1,
      });
    });

    test("requireReconnect_without_scopes_is_400", async () => {
      await connect(U1, "slack");
      const res = await patch("slack", {
        enabled: true,
        requireReconnect: true,
      });
      expect(res.status).toBe(400);
      expect((await json(res)).error).toBe("invalid_request");
      expect((await listUpstreamConnections(db, {}))[0]?.status).toBe(
        "connected",
      );
    });

    const refused = async (id: string, scopes: unknown, error: string) => {
      const before = await stored(id as ProviderId);
      const res = await patch(id, { scopes });
      expect(res.status).toBe(400);
      expect(await json(res)).toMatchObject({ error });
      expect(await stored(id as ProviderId)).toEqual(before);
      return res;
    };

    test("github_null_is_scopes_not_editable", async () => {
      await refused("github", null, "scopes_not_editable");
      await refused("notion", ["read"], "scopes_not_editable");
      await refused("linear", ["read"], "scopes_not_editable");
    });

    test("atlassian_override_outside_the_9_is_scope_forbidden", async () => {
      for (const bad of ["delete:jira-work", "search:rovo:agent-interface"]) {
        const res = await patch("atlassian", {
          scopes: ["offline_access", bad],
        });
        expect(res.status).toBe(400);
        expect(await json(res)).toEqual({
          error: "scope_forbidden",
          message: expect.stringContaining(bad),
        });
      }
      expect((await stored("atlassian")).scopes_override).toBeNull();
    });

    test("a_wildcard_or_default_is_scope_forbidden", async () => {
      await refused("slack", ["chat:*"], "scope_forbidden");
      await refused(
        "microsoft",
        [
          "openid",
          "profile",
          "offline_access",
          "https://graph.microsoft.com/.default",
        ],
        "scope_forbidden",
      );
    });

    test("empty_override_is_scope_required", async () => {
      await refused("slack", [], "scope_required");
    });

    test("microsoft_override_without_profile_is_scope_required", async () => {
      await refused(
        "microsoft",
        ["openid", "offline_access", "Mail.Read"],
        "scope_required",
      );
    });

    test("google_override_without_email_is_scope_required", async () => {
      await refused(
        "google",
        ["openid", "https://www.googleapis.com/auth/drive.readonly"],
        "scope_required",
      );
    });

    test("atlassian_override_without_offline_access_is_scope_required", async () => {
      await refused("atlassian", ["read:me"], "scope_required");
    });

    test("admin_routes_403_for_non_admin", async () => {
      for (const [method, path] of [
        ["GET", "/api/admin/upstream-providers"],
        ["PATCH", "/api/admin/upstream-providers/linear"],
        ["POST", "/api/admin/upstream-providers/linear/register"],
        ["POST", "/api/admin/upstream-providers/linear/test"],
      ] as const) {
        expect((await call(method, path, {}, member)).status).toBe(403);
      }
    });
  },
  {
    idp: [
      {
        sub: U1,
        email: `${U1}@x.test`,
        name: "admin",
        groups: ["cowork_users", "cowork_admins"],
      },
      {
        sub: U2,
        email: `${U2}@x.test`,
        name: "member",
        groups: ["cowork_users"],
      },
    ],
  },
);
