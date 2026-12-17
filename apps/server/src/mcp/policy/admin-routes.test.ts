import { beforeAll, beforeEach, expect, test } from "vitest";
import { ADMIN, lastAuditOf, PUBLIC, U1, U2 } from "../../testing/identity.js";
import { forEachServerEngine, request } from "../../testing/kit.js";
import { runLogin } from "../../testing/mock-idp.js";
import type {
  ClusterBackend,
  PolicyCluster,
  PolicyClusterStatus,
} from "./k8s.js";

/** Applies at once, unless held; then pending until released. */
function fakeCluster(backends: ClusterBackend[] = []) {
  let held = false;
  let n = 0;
  let status: PolicyClusterStatus = {
    generation: 0,
    observedGeneration: 0,
    valid: null,
    configHash: null,
    vmcpAuthzConfigHash: null,
    rolloutComplete: true,
  };
  const cluster: PolicyCluster & { hold(): void; release(): void } = {
    hold: () => {
      held = true;
    },
    release: () => {
      held = false;
    },
    async apply({ policies }) {
      n += 1;
      const hash = `h${n}-${policies.length}`;
      status = {
        generation: n,
        observedGeneration: n,
        valid: true,
        configHash: hash,
        vmcpAuthzConfigHash: hash,
        rolloutComplete: true,
      };
      return { generation: n };
    },
    async readStatus() {
      return held ? { ...status, rolloutComplete: false } : status;
    },
    async listBackends() {
      return backends;
    },
  };
  return cluster;
}

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

forEachServerEngine(
  "mcp policy admin routes",
  ({ db, deps, app, idp }) => {
    let admin: string;
    let member: string;

    beforeAll(async () => {
      admin = (await runLogin(app, idp, { host: ADMIN, sub: U1 })).cookie ?? "";
      member =
        (await runLogin(app, idp, { host: ADMIN, sub: U2 })).cookie ?? "";
    });

    beforeEach(async () => {
      await db.kysely.deleteFrom("app.mcp_policy_versions").execute();
      await db.kysely.deleteFrom("app.mcp_grants").execute();
      await db.kysely.deleteFrom("app.mcp_backends").execute();
      deps.policyCluster = fakeCluster([
        {
          id: "context7",
          kind: "MCPServerEntry",
          crName: "context7",
          title: "Context7",
        },
      ]);
    });

    const call = (method: string, path: string, cookie = admin) =>
      request(app, method, path, {
        host: ADMIN,
        cookie,
        body: method === "GET" ? undefined : {},
      });
    const grant = (backend = "context7", subject = "eng") =>
      db.kysely
        .insertInto("app.mcp_grants")
        .values({
          subject_type: "group",
          subject,
          backend,
          effect: "permit",
          actions: ["call"],
          created_by: U1,
        })
        .execute();

    /** The row reads applied a moment before the apply lock is released, so a client retries a 409. */
    async function retry(path: string) {
      let res = await call("POST", path);
      for (let i = 0; res.status === 409 && i < 40; i++) {
        await new Promise((r) => setTimeout(r, 25));
        res = await call("POST", path);
      }
      return res;
    }

    /** Polls GET versions/:v until it leaves `pending`, as P6's page does. */
    async function settled(version: number) {
      for (let i = 0; i < 100; i++) {
        const body = await json(
          await call("GET", `/api/admin/mcp/policy/versions/${version}`),
        );
        if (body.status !== "pending") return body;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error("still pending");
    }

    test("sync_then_list_backends", async () => {
      const synced = await call("POST", "/api/admin/mcp/backends/sync");
      expect(synced.status).toBe(200);
      expect(await json(synced)).toEqual({ synced: 1 });
      const list = await json(await call("GET", "/api/admin/mcp/backends"));
      expect(list.backends).toEqual([
        expect.objectContaining({
          id: "context7",
          kind: "entry",
          title: "Context7",
        }),
      ]);
      expect((await lastAuditOf(db, "mcp.backends.synced"))?.actorSub).toBe(U1);
    });

    test("a_backend_that_sorts_before_the_helper_warns_on_publish_and_rollback", async () => {
      deps.policyCluster = fakeCluster([
        {
          id: "context7",
          kind: "MCPServerEntry",
          crName: "context7",
          title: "Context7",
        },
        {
          id: "0-a",
          kind: "MCPServerEntry",
          crName: "0-a",
          title: "Zero",
        },
      ]);
      await call("POST", "/api/admin/mcp/backends/sync");
      const list = await json(await call("GET", "/api/admin/mcp/backends"));
      expect(
        list.backends.map((b: { id: string; sortsBeforeHelper: boolean }) => [
          b.id,
          b.sortsBeforeHelper,
        ]),
      ).toEqual([
        ["0-a", true],
        ["context7", false],
      ]);
      await grant();
      const logs: string[] = [];
      const log = deps.log;
      deps.log = (line) => logs.push(line);
      try {
        const warnings = [
          {
            code: "backend_sorts_before_helper",
            message: expect.stringContaining("0-a"),
            backends: ["0-a"],
          },
        ];
        const published = await retry("/api/admin/mcp/policy/publish");
        expect(published.status).toBe(202);
        const body = await json(published);
        expect(body).toEqual({
          versionId: expect.any(Number),
          status: "pending",
          sortsBeforeAppBackend: [],
          warnings,
        });
        expect((await settled(body.versionId)).status).toBe("applied");
        const unchanged = await retry("/api/admin/mcp/policy/publish");
        expect(unchanged.status).toBe(200);
        expect(await json(unchanged)).toMatchObject({
          changed: false,
          warnings,
        });
        const rolledBack = await retry(
          `/api/admin/mcp/policy/versions/${body.versionId}/apply`,
        );
        expect(rolledBack.status).toBe(202);
        expect(await json(rolledBack)).toMatchObject({ warnings });
        expect((await settled(body.versionId)).status).toBe("applied");
        expect(logs).toContainEqual(expect.stringContaining("0-a"));
      } finally {
        deps.log = log;
      }
    });

    test("publish_compiles_the_configured_app_resources", async () => {
      const entry = (id: string): ClusterBackend => ({
        id,
        kind: "MCPServerEntry",
        crName: id,
        title: id,
      });
      const config = deps.config;
      deps.config = {
        ...config,
        mcp: {
          ...(config.mcp as NonNullable<typeof config.mcp>),
          appResources: [
            { backend: "apps-stub", uri: "ui://apps-stub/view.html" },
          ],
        },
      };
      try {
        for (const [ids, early] of [
          [["apps-stub", "context7"], []],
          [["0-decoy", "apps-stub", "context7"], ["0-decoy"]],
        ] as const) {
          deps.policyCluster = fakeCluster(ids.map(entry));
          await call("POST", "/api/admin/mcp/backends/sync");
          const res = await retry("/api/admin/mcp/policy/publish");
          expect(res.status).toBe(202);
          const body = await json(res);
          expect(body.sortsBeforeAppBackend).toEqual(early);
          expect((await settled(body.versionId)).status).toBe("applied");
          const { cedar_text } = await db.kysely
            .selectFrom("app.mcp_policy_versions")
            .select("cedar_text")
            .where("version", "=", body.versionId)
            .executeTakeFirstOrThrow();
          expect(cedar_text).toContain('@id("app-ui-read-apps-stub")');
        }
      } finally {
        deps.config = config;
      }
    });

    test("publish_returns_202_pending_then_versions_show_applied", async ({
      skip,
    }) => {
      // Under PGlite the apply holds the only connection, so a read waits for it.
      if (db.engine === "pglite") skip();
      await call("POST", "/api/admin/mcp/backends/sync");
      await grant();
      const cluster = deps.policyCluster as ReturnType<typeof fakeCluster>;
      cluster.hold();
      const res = await call("POST", "/api/admin/mcp/policy/publish");
      expect(res.status).toBe(202);
      const body = await json(res);
      expect(body).toEqual({
        versionId: expect.any(Number),
        status: "pending",
        sortsBeforeAppBackend: [],
      });
      const list = await json(
        await call("GET", "/api/admin/mcp/policy/versions"),
      );
      expect(list.versions[0]).toMatchObject({
        version: body.versionId,
        status: "pending",
        createdBy: U1,
        createdByEmail: `${U1}@x.test`,
      });
      expect(list.versions[0]).not.toHaveProperty("cedarText");
      const busy = await call("POST", "/api/admin/mcp/policy/publish");
      expect(busy.status).toBe(409);
      expect(await json(busy)).toEqual({ error: "publish_in_progress" });
      cluster.release();
      expect((await settled(body.versionId)).status).toBe("applied");
    });

    test("publish_applies_and_unchanged_is_200", async () => {
      await call("POST", "/api/admin/mcp/backends/sync");
      await grant();
      const res = await retry("/api/admin/mcp/policy/publish");
      expect(res.status).toBe(202);
      const { versionId } = await json(res);
      const view = await settled(versionId);
      expect(view).toMatchObject({
        version: versionId,
        status: "applied",
        error: null,
        createdBy: U1,
        createdByEmail: `${U1}@x.test`,
      });
      expect(typeof view.createdAt).toBe("string");
      expect(typeof view.appliedAt).toBe("string");
      const again = await retry("/api/admin/mcp/policy/publish");
      expect(again.status).toBe(200);
      expect(await json(again)).toEqual({
        versionId,
        status: "applied",
        changed: false,
        sortsBeforeAppBackend: [],
      });
    });

    test("rollback_route_returns_202_pending", async () => {
      await call("POST", "/api/admin/mcp/backends/sync");
      await grant();
      const v1 = (await json(await retry("/api/admin/mcp/policy/publish")))
        .versionId;
      await settled(v1);
      await grant("context7", "ops");
      const v2 = (await json(await retry("/api/admin/mcp/policy/publish")))
        .versionId;
      await settled(v2);
      const back = await retry(`/api/admin/mcp/policy/versions/${v1}/apply`);
      expect(back.status).toBe(202);
      expect(await json(back)).toEqual({ versionId: v1, status: "pending" });
      expect((await settled(v1)).status).toBe("applied");
      expect(
        (await json(await call("GET", `/api/admin/mcp/policy/versions/${v2}`)))
          .status,
      ).toBe("rolled_back");
    });

    test("dry_run_route_answers_decision", async () => {
      await call("POST", "/api/admin/mcp/backends/sync");
      await grant("context7", "cowork_users");
      const body = {
        userId: U2,
        clientKind: "desktop",
        backend: "context7",
        tool: "search",
        action: "call",
        version: "draft",
      };
      const res = await request(app, "POST", "/api/admin/mcp/policy/dry-run", {
        host: ADMIN,
        cookie: admin,
        body,
      });
      expect(res.status).toBe(200);
      expect(await json(res)).toMatchObject({
        decision: "allow",
        groups: ["cowork_users"],
      });
      const auto = await request(app, "POST", "/api/admin/mcp/policy/dry-run", {
        host: ADMIN,
        cookie: admin,
        body: { ...body, clientKind: "automation", automationId: "a1" },
      });
      expect((await json(auto)).decision).toBe("deny");
      const bad = await request(app, "POST", "/api/admin/mcp/policy/dry-run", {
        host: ADMIN,
        cookie: admin,
        body: { ...body, action: "delete" },
      });
      expect(bad.status).toBe(400);
    });

    test("get_one_version_returns_view_and_404s_unknown", async () => {
      const missing = await call(
        "GET",
        "/api/admin/mcp/policy/versions/999999",
      );
      expect(missing.status).toBe(404);
      expect(await json(missing)).toEqual({ error: "not_found" });
      expect(
        (await call("GET", "/api/admin/mcp/policy/versions/abc")).status,
      ).toBe(404);
      expect(
        (await call("POST", "/api/admin/mcp/policy/versions/999999/apply"))
          .status,
      ).toBe(404);
      // Past int4: Postgres would refuse the bind with a 500.
      for (const [method, path] of [
        ["GET", "/api/admin/mcp/policy/versions/9999999999"],
        ["POST", "/api/admin/mcp/policy/versions/9999999999/apply"],
      ] as const) {
        expect([path, (await call(method, path)).status]).toEqual([path, 404]);
      }
    });

    test("publish_refuses_grant_for_unknown_backend", async () => {
      await grant("nope");
      const res = await retry("/api/admin/mcp/policy/publish");
      expect(res.status).toBe(400);
      expect((await json(res)).error).toBe("unknown_backend");
    });

    test("skills_canary_route_shows_the_last_check", async () => {
      const path = "/api/admin/mcp/skills/canary";
      deps.skillCanary = undefined;
      const off = await call("GET", path);
      expect(off.status).toBe(503);
      expect(await json(off)).toEqual({ error: "canary_unavailable" });
      const state = {
        checkedAt: "2026-12-15T00:00:00.000Z",
        index: "other" as const,
        absent: "unknown" as const,
        agents: "ours" as const,
        sortsBeforeHelper: ["0-a"],
        detail: "1 skills read, 0 ours",
      };
      let last: typeof state | null = null;
      deps.skillCanary = {
        state: () => last,
        check: async () => state,
        start: () => () => {},
      };
      expect(await json(await call("GET", path))).toEqual({ canary: null });
      last = state;
      expect(await json(await call("GET", path))).toEqual({ canary: state });
      deps.skillCanary = undefined;
    });

    test("admin_routes_403_for_non_admin", async () => {
      for (const [method, path] of [
        ["GET", "/api/admin/mcp/policy/versions"],
        ["GET", "/api/admin/mcp/policy/versions/1"],
        ["POST", "/api/admin/mcp/policy/publish"],
        ["POST", "/api/admin/mcp/policy/versions/1/apply"],
        ["GET", "/api/admin/mcp/backends"],
        ["POST", "/api/admin/mcp/backends/sync"],
        ["POST", "/api/admin/mcp/policy/dry-run"],
        ["GET", "/api/admin/mcp/skills/canary"],
      ] as const) {
        expect((await call(method, path, member)).status).toBe(403);
        // The public host never serves admin routes.
        expect(
          (await request(app, method, path, { host: PUBLIC, cookie: admin }))
            .status,
        ).toBe(404);
      }
    });

    test("admin_routes_503_without_policy_cluster", async () => {
      deps.policyCluster = undefined;
      for (const [method, path] of [
        ["GET", "/api/admin/mcp/policy/versions"],
        ["GET", "/api/admin/mcp/policy/versions/1"],
        ["POST", "/api/admin/mcp/policy/publish"],
        ["POST", "/api/admin/mcp/policy/versions/1/apply"],
        ["GET", "/api/admin/mcp/backends"],
        ["POST", "/api/admin/mcp/backends/sync"],
        ["POST", "/api/admin/mcp/policy/dry-run"],
        ["GET", "/api/admin/mcp/skills/canary"],
      ] as const) {
        const res = await call(method, path);
        expect(res.status).toBe(503);
        expect(await json(res)).toEqual({ error: "cluster_unavailable" });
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
