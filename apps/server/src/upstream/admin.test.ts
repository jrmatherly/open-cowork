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
import { seedProviders } from "./providers.js";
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
    const connect = (userId: string, p: "linear" | "github") =>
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
      );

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
        allowAutomations: false,
      });
      const providers = await listUpstreamProviders(db, config);
      expect(JSON.stringify(providers)).not.toMatch(/secret/i);
      expect(providers.find((p) => p.id === "github")?.clientConfigured).toBe(
        false,
      );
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
        scopes: ["read"],
      });
      expect(res.status).toBe(200);
      expect(await json(res)).toMatchObject({
        id: "linear",
        enabled: true,
        allowAutomationsDefault: true,
        scopes: ["read"],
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
      expect(list.providers).toHaveLength(7);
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
