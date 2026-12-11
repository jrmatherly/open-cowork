import { beforeAll, beforeEach, expect, test } from "vitest";
import { ADMIN, lastAuditOf, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";
import { providerRow } from "../testing/upstream.js";
import { seedProviders } from "../upstream/providers.js";
import { saveConnection } from "../upstream/store.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

forEachServerEngine(
  "admin upstream connections",
  ({ app, idp, db, config }) => {
    let admin: string;
    let member: string;
    beforeAll(async () => {
      admin = (await runLogin(app, idp, { host: ADMIN, sub: U1 }))
        .cookie as string;
      member = (await runLogin(app, idp, { host: ADMIN, sub: U2 }))
        .cookie as string;
    });
    beforeEach(async () => {
      await db.kysely.deleteFrom("app.upstream_connections").execute();
      await db.kysely.deleteFrom("app.upstream_providers").execute();
      await seedProviders(db, config);
    });
    const call = (method: string, path: string, cookie = admin) =>
      request(app, method, path, { host: ADMIN, cookie });
    // Unregistered DCR providers have no revoke URL, so a revoke makes no network call.
    const connect = (userId: string, p: "linear" | "notion") =>
      saveConnection(
        {
          db,
          keyring: config.keyring,
          providers: async () => providerRow(p),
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

    test("list never includes token fields", async () => {
      await connect(U1, "linear");
      const res = await call("GET", "/api/admin/upstream-connections");
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain("secret-access");
      expect(text).not.toContain("secret-refresh");
      const { connections } = JSON.parse(text);
      expect(connections).toHaveLength(1);
      expect(Object.keys(connections[0]).sort()).toEqual([
        "accessExpiresAt",
        "allowAutomations",
        "connectedAt",
        "externalAccountLabel",
        "id",
        "lastError",
        "lastUsedAt",
        "missingScopes",
        "provider",
        "refreshExpiresAt",
        "scopes",
        "status",
        "userEmail",
        "userId",
      ]);
      expect(connections[0]).toMatchObject({
        userId: U1,
        userEmail: `${U1}@x.test`,
        provider: "linear",
        status: "connected",
        scopes: ["read"],
      });
    });

    test("revoke calls revokeUpstreamConnection with the admin as actor", async () => {
      await connect(U2, "linear");
      const [row] = (
        await json(await call("GET", "/api/admin/upstream-connections"))
      ).connections;
      const res = await call(
        "DELETE",
        `/api/admin/upstream-connections/${row.id}`,
      );
      expect(res.status).toBe(204);
      expect(await lastAuditOf(db, "upstream.revoked")).toMatchObject({
        actorSub: U1,
        targetId: row.id,
        result: "ok",
      });
      const after = await db.kysely
        .selectFrom("app.upstream_connections")
        .select(["status", "access_token_enc", "refresh_token_enc"])
        .where("id", "=", row.id)
        .executeTakeFirstOrThrow();
      expect(after).toEqual({
        status: "revoked",
        access_token_enc: null,
        refresh_token_enc: null,
      });
      for (const id of [crypto.randomUUID(), "not-a-uuid"]) {
        const missing = await call(
          "DELETE",
          `/api/admin/upstream-connections/${id}`,
        );
        expect([id, missing.status]).toEqual([id, 404]);
        expect(await json(missing)).toEqual({ error: "not_found" });
      }
    });

    test("filter by provider", async () => {
      await connect(U1, "linear");
      await connect(U1, "notion");
      await connect(U2, "linear");
      const by = async (q: string) =>
        (
          await json(await call("GET", `/api/admin/upstream-connections?${q}`))
        ).connections.map(
          (r: { userId: string; provider: string }) =>
            `${r.userId}:${r.provider}`,
        );
      expect(await by("provider=notion")).toEqual([`${U1}:notion`]);
      expect(await by(`provider=linear&userId=${U2}`)).toEqual([
        `${U2}:linear`,
      ]);
      expect(await by(`userId=${U1}`)).toEqual([
        `${U1}:linear`,
        `${U1}:notion`,
      ]);
      const bad = await call(
        "GET",
        "/api/admin/upstream-connections?provider=jira",
      );
      expect(bad.status).toBe(400);
      expect(await json(bad)).toMatchObject({ error: "invalid_request" });
    });

    test("non-admin gets 403", async () => {
      for (const [method, path] of [
        ["GET", "/api/admin/upstream-connections"],
        ["DELETE", `/api/admin/upstream-connections/${crypto.randomUUID()}`],
      ] as const) {
        const none = await request(app, method, path, { host: ADMIN });
        expect([path, none.status]).toEqual([path, 401]);
        const r = await call(method, path, member);
        expect([path, r.status]).toEqual([path, 403]);
        expect(await json(r)).toEqual({ error: "forbidden" });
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
