import { beforeAll, beforeEach, expect, test } from "vitest";
import { compilePolicy } from "../mcp/cedar/compile.js";
import type { PolicyCluster } from "../mcp/policy/k8s.js";
import { ADMIN, lastAuditOf, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";

/** Applies at once and counts every apply. */
function countingCluster() {
  let n = 0;
  const cluster: PolicyCluster & { applies(): number } = {
    applies: () => n,
    async apply() {
      n += 1;
      return { generation: n };
    },
    async readStatus() {
      return {
        generation: n,
        observedGeneration: n,
        valid: true,
        configHash: `h${n}`,
        vmcpAuthzConfigHash: `h${n}`,
        rolloutComplete: true,
      };
    },
    async listBackends() {
      return [];
    },
  };
  return cluster;
}

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

const GRANT = {
  subjectType: "group",
  subject: "cowork_eng",
  backend: "context7",
  tool: null,
  effect: "permit",
  actions: ["call"],
  conditions: {},
};

forEachServerEngine(
  "admin mcp grants",
  ({ app, deps, idp, db }) => {
    let cookie: string;
    let cluster: ReturnType<typeof countingCluster>;
    beforeAll(async () => {
      cookie = (await runLogin(app, idp, { host: ADMIN, sub: U1 }))
        .cookie as string;
    });
    beforeEach(async () => {
      await db.kysely.deleteFrom("app.mcp_policy_versions").execute();
      await db.kysely.deleteFrom("app.mcp_grants").execute();
      await db.kysely.deleteFrom("app.mcp_backends").execute();
      await db.kysely
        .insertInto("app.mcp_backends")
        .values({
          id: "context7",
          kind: "entry",
          cr_name: "context7",
          title: "Context7",
        })
        .execute();
      cluster = countingCluster();
      deps.policyCluster = cluster;
    });
    const call = (method: string, path: string, body?: unknown) =>
      request(app, method, path, { host: ADMIN, cookie, body });
    const add = (g: unknown = GRANT) =>
      call("POST", "/api/admin/mcp/grants", g);

    test("grant add does not apply until publish is called", async () => {
      const res = await add();
      expect(res.status).toBe(201);
      const g = await json(res);
      expect(g).toMatchObject({ ...GRANT, id: expect.any(String) });
      expect(await lastAuditOf(db, "mcp.grant.added")).toMatchObject({
        actorSub: U1,
        targetType: "mcp_grant",
        targetId: g.id,
        result: "ok",
      });
      expect(cluster.applies()).toBe(0);
      expect(
        await db.kysely
          .selectFrom("app.mcp_policy_versions")
          .select("version")
          .execute(),
      ).toEqual([]);

      const pub = await call("POST", "/api/admin/mcp/policy/publish", {});
      expect(pub.status).toBe(202);
      const { versionId } = await json(pub);
      let status = "pending";
      for (let i = 0; status === "pending" && i < 100; i++) {
        await new Promise((r) => setTimeout(r, 20));
        status = (
          await json(
            await call("GET", `/api/admin/mcp/policy/versions/${versionId}`),
          )
        ).status;
      }
      expect(status).toBe("applied");
      expect(cluster.applies()).toBe(1);
    });

    test("grant with a newline in subject is 400 invalid_grant", async () => {
      const res = await add({ ...GRANT, subject: "eng\nforbid" });
      expect(res.status).toBe(400);
      expect(await json(res)).toMatchObject({ error: "invalid_grant" });
      expect(
        await db.kysely.selectFrom("app.mcp_grants").select("id").execute(),
      ).toEqual([]);
    });

    test("grant whose subject does not match subjectType is 400 invalid_grant", async () => {
      for (const g of [
        { ...GRANT, subjectType: "all" },
        { ...GRANT, subject: null },
      ]) {
        const res = await add(g);
        expect(res.status).toBe(400);
        expect(await json(res)).toMatchObject({ error: "invalid_grant" });
      }
      expect(
        await db.kysely.selectFrom("app.mcp_grants").select("id").execute(),
      ).toEqual([]);
    });

    test("preview is invalid for a grant whose backend is no longer synced", async () => {
      const g = await json(await add());
      await db.kysely.deleteFrom("app.mcp_backends").execute();
      const body = await json(
        await call("POST", "/api/admin/mcp/policy/preview", {}),
      );
      expect(body.valid).toBe(false);
      expect(body.errors).toEqual([
        `Grant ${g.id}: backend context7 is not synced`,
      ]);
      expect(body.cedar).toContain(`grant-${g.id}`);
    });

    test("grant for an unknown backend is 400 unknown_backend", async () => {
      const res = await add({ ...GRANT, backend: "github" });
      expect(res.status).toBe(400);
      expect(await json(res)).toMatchObject({ error: "unknown_backend" });
      const helper = await add({ ...GRANT, backend: "0-openwork-helper" });
      expect(helper.status).toBe(400);
      expect(
        await db.kysely.selectFrom("app.mcp_grants").select("id").execute(),
      ).toEqual([]);
    });

    test("preview reports valid, cedar and a diff against the applied version", async () => {
      const first = await json(await add());
      const applied = compilePolicy(
        [{ ...GRANT, id: first.id } as never],
        ["context7"],
      );
      await db.kysely
        .insertInto("app.mcp_policy_versions")
        .values({
          cedar_text: applied.text,
          sha256: Buffer.from(applied.sha256, "hex"),
          status: "applied",
          created_by: U1,
          applied_at: new Date(),
        })
        .execute();
      await call("DELETE", `/api/admin/mcp/grants/${first.id}`);
      const second = await json(await add({ ...GRANT, subject: "cowork_ops" }));

      const res = await call("POST", "/api/admin/mcp/policy/preview", {});
      expect(res.status).toBe(200);
      const body = await json(res);
      expect(body.valid).toBe(true);
      expect(body.errors).toEqual([]);
      expect(body.cedar).toContain(`grant-${second.id}`);
      expect(body.cedar).not.toContain(`grant-${first.id}`);
      expect(body.diff.added).toEqual([
        expect.stringContaining(`grant-${second.id}`),
      ]);
      expect(body.diff.removed).toEqual([
        expect.stringContaining(`grant-${first.id}`),
      ]);
    });

    test("preview with no applied version diffs against the seed policy", async () => {
      const g = await json(await add());
      const body = await json(
        await call("POST", "/api/admin/mcp/policy/preview", {}),
      );
      expect(body.valid).toBe(true);
      // The seed has no backend forbids, so the first publish adds the synced backend's.
      expect(body.diff).toEqual({
        added: [
          expect.stringContaining('@id("agent-block-backend-context7")'),
          expect.stringContaining(`grant-${g.id}`),
        ],
        removed: [],
      });
      expect(body.cedar.split("\n")).toEqual(
        expect.arrayContaining(compilePolicy([], []).policies),
      );
    });

    test("preview_includes_app_ui_reads", async () => {
      const preview = async () =>
        json(await call("POST", "/api/admin/mcp/policy/preview", {}));
      const config = deps.config;
      deps.config = {
        ...config,
        mcp: {
          ...(config.mcp as NonNullable<typeof config.mcp>),
          appResources: [
            { backend: "context7", uri: "ui://context7/view.html" },
          ],
        },
      };
      try {
        const body = await preview();
        expect(body.cedar).toContain('@id("app-ui-read-context7")');
        expect(body.valid).toBe(true);
        expect(body.sortsBeforeAppBackend).toEqual([]);
        await db.kysely
          .insertInto("app.mcp_backends")
          .values({
            id: "0-decoy",
            kind: "entry",
            cr_name: "0-decoy",
            title: "Decoy",
          })
          .execute();
        expect((await preview()).sortsBeforeAppBackend).toEqual(["0-decoy"]);
      } finally {
        deps.config = config;
      }
      const off = await preview();
      expect(off.cedar).not.toContain("app-ui-read");
      expect(off.sortsBeforeAppBackend).toEqual([]);
    });

    test("list returns createdBy", async () => {
      const g = await json(await add());
      await db.kysely
        .insertInto("app.mcp_grants")
        .values({
          subject_type: "all",
          subject: null,
          backend: "context7",
          tool: "x",
          effect: "forbid",
          actions: ["call"],
          conditions: "{}",
          created_by: "system",
        })
        .execute();
      const res = await call("GET", "/api/admin/mcp/grants");
      expect(res.status).toBe(200);
      const { grants } = await json(res);
      expect(grants).toHaveLength(2);
      expect(grants).toEqual(
        expect.arrayContaining([
          {
            ...GRANT,
            id: g.id,
            createdBy: U1,
            createdByEmail: `${U1}@x.test`,
            subjectEmail: null,
          },
          expect.objectContaining({
            tool: "x",
            createdBy: "system",
            createdByEmail: null,
          }),
        ]),
      );
    });

    test("a user grant added by email is stored under the user's id and listed with the email", async () => {
      const res = await add({
        ...GRANT,
        subjectType: "user",
        subject: `${U1.toUpperCase()}@X.TEST`,
      });
      expect(res.status).toBe(201);
      expect((await json(res)).subject).toBe(U1);
      const { grants } = await json(await call("GET", "/api/admin/mcp/grants"));
      expect(grants).toEqual([
        expect.objectContaining({
          subjectType: "user",
          subject: U1,
          subjectEmail: `${U1}@x.test`,
        }),
      ]);
    });

    test("a user grant for an unknown email is 400 unknown_user, and audited", async () => {
      const res = await add({
        ...GRANT,
        subjectType: "user",
        subject: "nobody@x.test",
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "unknown_user" });
      expect(await lastAuditOf(db, "mcp.grant.added")).toMatchObject({
        result: "error",
      });
    });

    test("an email shared with a removed user resolves to the active one; two active ones are 400 ambiguous_user", async () => {
      const users = (id: string, status: "active" | "removed") => ({
        id,
        email: "Shared@x.test",
        name: id,
        status,
      });
      await db.kysely
        .insertInto("app.users")
        .values([users("dup-old", "removed"), users("dup-new", "active")])
        .execute();
      const ok = await add({
        ...GRANT,
        subjectType: "user",
        subject: "shared@x.test",
      });
      expect(ok.status).toBe(201);
      expect((await json(ok)).subject).toBe("dup-new");
      await db.kysely
        .updateTable("app.users")
        .set({ status: "active" })
        .where("id", "=", "dup-old")
        .execute();
      const twice = await add({
        ...GRANT,
        subjectType: "user",
        subject: "shared@x.test",
      });
      expect(twice.status).toBe(400);
      expect(await twice.json()).toMatchObject({ error: "ambiguous_user" });
      await db.kysely
        .deleteFrom("app.users")
        .where("id", "in", ["dup-old", "dup-new"])
        .execute();
    });

    test("a user subject with no user row lists a null email; a group name with @ is kept as typed", async () => {
      await add({ ...GRANT, subjectType: "user", subject: "gone-sub" });
      await add({ ...GRANT, subject: "team@example" });
      const { grants } = await json(await call("GET", "/api/admin/mcp/grants"));
      expect(grants).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ subject: "gone-sub", subjectEmail: null }),
          expect.objectContaining({
            subjectType: "group",
            subject: "team@example",
            subjectEmail: null,
          }),
        ]),
      );
    });

    test("grant with the same action twice is 400 invalid_request", async () => {
      const res = await add({ ...GRANT, actions: ["call", "call"] });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        error: "invalid_request",
        message: expect.stringContaining("actions"),
      });
    });

    test("every grants route is 401 without a session and 403 for a member", async () => {
      const member = (await runLogin(app, idp, { host: ADMIN, sub: U2 }))
        .cookie as string;
      for (const [method, path] of [
        ["GET", "/api/admin/mcp/grants"],
        ["POST", "/api/admin/mcp/grants"],
        ["DELETE", `/api/admin/mcp/grants/${crypto.randomUUID()}`],
        ["POST", "/api/admin/mcp/policy/preview"],
      ] as const) {
        const none = await request(app, method, path, { host: ADMIN });
        expect([path, none.status]).toEqual([path, 401]);
        const r = await request(app, method, path, {
          host: ADMIN,
          cookie: member,
        });
        expect([path, r.status]).toEqual([path, 403]);
        expect(await r.json()).toEqual({ error: "forbidden" });
      }
    });

    test("delete removes the grant and audits mcp.grant.removed", async () => {
      const g = await json(await add());
      const res = await call("DELETE", `/api/admin/mcp/grants/${g.id}`);
      expect(res.status).toBe(204);
      expect(await lastAuditOf(db, "mcp.grant.removed")).toMatchObject({
        targetId: g.id,
        result: "ok",
      });
      expect(
        (await call("DELETE", `/api/admin/mcp/grants/${g.id}`)).status,
      ).toBe(404);
      expect(
        (await call("DELETE", "/api/admin/mcp/grants/not-a-uuid")).status,
      ).toBe(404);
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
