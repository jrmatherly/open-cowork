import { createHash } from "node:crypto";
import { getPublished, saveDraft, withTx } from "@open-cowork/core";
import { beforeAll, beforeEach, expect, test } from "vitest";
import type { ServerDeps } from "../deps.js";
import { UpstreamUnavailable } from "../models/errors.js";
import { ADMIN, lastAuditOf, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();
const KEY = `ocw_k_${"a".repeat(43)}`;
const models = (offeredModels: () => Promise<string[]>) =>
  ({ offeredModels }) as unknown as ServerDeps["models"];

forEachServerEngine(
  "admin org config",
  ({ app, deps, idp, db, config }) => {
    const org = () => config.org.id;
    let admin: string;
    let member: string;
    beforeAll(async () => {
      admin = (await runLogin(app, idp, { host: ADMIN, sub: U1 }))
        .cookie as string;
      member = (await runLogin(app, idp, { host: ADMIN, sub: U2 }))
        .cookie as string;
    });
    beforeEach(async () => {
      await db.kysely.deleteFrom("app.org_config_versions").execute();
      deps.models = undefined;
    });
    const call = (
      method: string,
      path: string,
      body?: unknown,
      cookie = admin,
    ) => request(app, method, path, { host: ADMIN, cookie, body });
    const save = (config: unknown) =>
      call("POST", "/api/admin/org-config/versions", { config });
    const storedSha = async (v: number) => {
      const { config } = await json(
        await call("GET", `/api/admin/org-config/versions/${v}`),
      );
      return createHash("sha256").update(JSON.stringify(config)).digest("hex");
    };
    const audits = (action: string) =>
      db.kysely
        .selectFrom("app.audit_log")
        .select("seq")
        .where("action", "=", action)
        .execute();
    const rows = () =>
      db.kysely
        .selectFrom("app.org_config_versions")
        .select(["version", "published"])
        .execute();

    test("save stores a draft, lists it and reads it back", async () => {
      // jsonb stores shorter keys first, so the stored order differs from the body's.
      const res = await save({
        instructions: [`${config.publicUrl}/rules.md`],
        small_model: "ocw-llms/m1",
      });
      expect(res.status).toBe(201);
      const { version } = await json(res);
      expect(await lastAuditOf(db, "org_config.saved")).toMatchObject({
        actorSub: U1,
        targetType: "org_config",
        targetId: null,
        after: { sha256: await storedSha(version) },
        result: "ok",
      });
      const list = await json(
        await call("GET", "/api/admin/org-config/versions"),
      );
      expect(list).toEqual({
        versions: [
          {
            version,
            published: false,
            createdBy: U1,
            createdByEmail: `${U1}@x.test`,
            createdAt: expect.any(String),
            publishedAt: null,
          },
        ],
      });
      const one = await call(
        "GET",
        `/api/admin/org-config/versions/${version}`,
      );
      expect(await json(one)).toEqual({
        version,
        config: {
          instructions: [`${config.publicUrl}/rules.md`],
          small_model: "ocw-llms/m1",
        },
      });
    });

    test("save rejects env refs, secrets and forbidden keys", async () => {
      const res = await save({
        default_agent: "{env:TOKEN}",
        logLevel: `Bearer ${KEY}`,
        plugin: ["x"],
      });
      expect(res.status).toBe(422);
      expect(await json(res)).toEqual({
        error: "invalid_config",
        details: [
          {
            path: "$.default_agent",
            message:
              "{env:…} is not allowed; the server adds {env:TOKEN} itself",
          },
          {
            path: "$.logLevel",
            message: "looks like a secret; not allowed in org config",
          },
          {
            path: "$.plugin",
            message: "plugins run code on the user's machine",
          },
        ],
      });
      expect(await rows()).toEqual([]);
    });

    test("instructions must be on the server's public origin", async () => {
      expect(
        (await save({ instructions: [`${config.publicUrl}/rules.md`] })).status,
      ).toBe(201);
      const res = await save({ instructions: ["https://evil.test/rules.md"] });
      expect(res.status).toBe(422);
      expect(await json(res)).toEqual({
        error: "invalid_config",
        details: [
          {
            path: "$.instructions[0]",
            message: `must be an https URL on ${config.publicUrl}`,
          },
        ],
      });
    });

    test("save of a non-object is 422; no config or a non-JSON body is 400", async () => {
      expect((await save(null)).status).toBe(422);
      expect((await save([])).status).toBe(422);
      expect(
        (await call("POST", "/api/admin/org-config/versions", {})).status,
      ).toBe(400);
      const bad = await request(app, "POST", "/api/admin/org-config/versions", {
        host: ADMIN,
        cookie: admin,
        headers: { "content-type": "application/json" },
      });
      expect(bad.status).toBe(400);
    });

    test("unknown or malformed version ids are 404", async () => {
      for (const v of ["999999", "abc", "1.5", "01", "-1", "99999999999"]) {
        for (const [method, path] of [
          ["GET", `/api/admin/org-config/versions/${v}`],
          ["POST", `/api/admin/org-config/versions/${v}/publish`],
        ] as const) {
          const r = await call(method, path);
          expect([path, r.status]).toEqual([path, 404]);
          expect(await json(r)).toEqual({ error: "not_found" });
        }
      }
    });

    test("publish re-validates the stored row", async () => {
      const { version } = await withTx(db, (t) =>
        saveDraft(t, org(), { mcp: { tools: {} } }, U1),
      );
      const res = await call(
        "POST",
        `/api/admin/org-config/versions/${version}/publish`,
      );
      expect(res.status).toBe(422);
      expect(await json(res)).toEqual({
        error: "invalid_config",
        details: [
          {
            path: "$.mcp",
            message:
              "MCP reaches users only through vMCP's tools entry, which the server adds (D12)",
          },
        ],
      });
      expect(await getPublished(db, org())).toBeNull();
    });

    test("publish audits org_config.published with version and sha256 of config", async () => {
      const v1 = (
        await json(
          await save({ model: "ocw-llms/a", disabled_providers: ["x"] }),
        )
      ).version;
      const v2 = (await json(await save({ model: "ocw-llms/b" }))).version;
      for (const v of [v1, v2, v1]) {
        const res = await call(
          "POST",
          `/api/admin/org-config/versions/${v}/publish`,
        );
        expect(res.status).toBe(204);
      }
      expect(await getPublished(db, org())).toEqual({
        version: v1,
        config: { model: "ocw-llms/a", disabled_providers: ["x"] },
      });
      const stored = await json(
        await call("GET", `/api/admin/org-config/versions/${v1}`),
      );
      expect(await lastAuditOf(db, "org_config.published")).toMatchObject({
        actorSub: U1,
        targetType: "org_config",
        targetId: String(v1),
        after: {
          version: v1,
          sha256: createHash("sha256")
            .update(JSON.stringify(stored.config))
            .digest("hex"),
        },
        result: "ok",
      });
    });

    test("two concurrent publishes both answer 204 and one row is published", async () => {
      const v1 = (await json(await save({ model: "ocw-llms/1" }))).version;
      const v2 = (await json(await save({ model: "ocw-llms/2" }))).version;
      for (let round = 0; round < 5; round++) {
        const [a, b] = await Promise.all([
          call("POST", `/api/admin/org-config/versions/${v1}/publish`),
          call("POST", `/api/admin/org-config/versions/${v2}/publish`),
        ]);
        expect([a.status, b.status]).toEqual([204, 204]);
        expect(
          (await rows()).filter((r) => r.published).map((r) => r.version),
        ).toHaveLength(1);
      }
    });

    test("validate answers 204 or the save's 422 and writes nothing", async () => {
      const before = (await audits("org_config.saved")).length;
      const ok = await call("POST", "/api/admin/org-config/validate", {
        config: { instructions: [`${config.publicUrl}/rules.md`] },
      });
      expect(ok.status).toBe(204);
      const bad = await call("POST", "/api/admin/org-config/validate", {
        config: { default_agent: "{env:HOME}" },
      });
      expect(bad.status).toBe(422);
      expect(await json(bad)).toEqual({
        error: "invalid_config",
        details: [
          {
            path: "$.default_agent",
            message:
              "{env:…} is not allowed; the server adds {env:TOKEN} itself",
          },
        ],
      });
      expect(
        (await call("POST", "/api/admin/org-config/validate", {})).status,
      ).toBe(400);
      expect(await rows()).toEqual([]);
      expect((await audits("org_config.saved")).length).toBe(before);
    });

    test("seed returns provider ocw-llms with the offered models and no baseURL, npm or apiKey", async () => {
      deps.models = models(async () => ["m1", "m2"]);
      const res = await call("POST", "/api/admin/org-config/seed");
      expect(res.status).toBe(200);
      const seeded = await json(res);
      expect(seeded).toEqual({
        config: {
          provider: {
            "ocw-llms": { name: "Open CoWork", models: { m1: {}, m2: {} } },
          },
        },
      });
      expect(
        (await call("POST", "/api/admin/org-config/validate", seeded)).status,
      ).toBe(204);
      expect(await rows()).toEqual([]);
    });

    test("seed without deps.models is 503 models_not_configured", async () => {
      const res = await call("POST", "/api/admin/org-config/seed");
      expect(res.status).toBe(503);
      expect(await json(res)).toEqual({ error: "models_not_configured" });
    });

    test("seed when CPA is down is 503 upstream_unavailable", async () => {
      deps.models = models(async () => {
        throw new UpstreamUnavailable();
      });
      const res = await call("POST", "/api/admin/org-config/seed");
      expect(res.status).toBe(503);
      expect(await json(res)).toEqual({ error: "upstream_unavailable" });
    });

    test("seed with no model key yet is 503 no_model_keys", async () => {
      deps.models = models(async () => {
        throw new UpstreamUnavailable("no_model_keys");
      });
      const res = await call("POST", "/api/admin/org-config/seed");
      expect(res.status).toBe(503);
      expect(await json(res)).toEqual({ error: "no_model_keys" });
    });

    test("non-admin gets 403", async () => {
      for (const [method, path] of [
        ["GET", "/api/admin/org-config/versions"],
        ["GET", "/api/admin/org-config/versions/1"],
        ["POST", "/api/admin/org-config/versions"],
        ["POST", "/api/admin/org-config/versions/1/publish"],
        ["POST", "/api/admin/org-config/seed"],
        ["POST", "/api/admin/org-config/validate"],
      ] as const) {
        const none = await request(app, method, path, { host: ADMIN });
        expect([path, none.status]).toEqual([path, 401]);
        const r = await call(
          method,
          path,
          method === "POST" ? { config: {} } : undefined,
          member,
        );
        expect([path, r.status]).toEqual([path, 403]);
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
