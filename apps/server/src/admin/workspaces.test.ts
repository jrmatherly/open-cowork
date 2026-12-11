import { randomUUID } from "node:crypto";
import { testWorkspacesConfig } from "@open-cowork/core/testing";
import { beforeAll, expect, test } from "vitest";
import { createApp } from "../http/app.js";
import { HttpError } from "../http/errors.js";
import { SeatLimitError } from "../models/errors.js";
import {
  ADMIN,
  auditCount,
  lastAuditOf,
  seedUser,
  U1,
  U2,
} from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";
import { fakeKube, fakeModels } from "../testing/workspaces.js";
import { slugFor } from "../workspaces/render.js";
import { createWorkspaceService } from "../workspaces/service.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

forEachServerEngine(
  "admin workspaces",
  ({ db, deps: kitDeps, app: kitApp, clock, idp }) => {
    let admin: string;
    let member: string;
    beforeAll(async () => {
      admin = (await runLogin(kitApp, idp, { host: ADMIN, sub: U1 }))
        .cookie as string;
      member = (await runLogin(kitApp, idp, { host: ADMIN, sub: U2 }))
        .cookie as string;
    });

    function setup(
      o: { admit?: () => Promise<"ok" | "full">; noService?: boolean } = {},
    ) {
      const kube = fakeKube();
      const p5 = fakeModels();
      const deps = makeTestDeps(
        { db, config: { ...kitDeps.config, workspaces: testWorkspacesConfig } },
        { now: clock.now, models: p5.models },
      );
      const svc = createWorkspaceService(deps, kube, {
        admit: o.admit ?? (async () => "ok"),
        withAdmissionLock: (fn) => fn(),
        pollMs: 10,
      });
      if (!o.noService) deps.workspaces = svc;
      const app = createApp(deps);
      const call = (
        method: string,
        path: string,
        body?: unknown,
        cookie = admin,
      ) => request(app, method, path, { host: ADMIN, cookie, body });
      return { app, call, kube, p5, svc };
    }

    const rowOf = (userId: string) =>
      db.kysely
        .selectFrom("app.workspaces")
        .selectAll()
        .where("user_id", "=", userId)
        .executeTakeFirst();

    /** A member with a workspace, suspended unless `running`. */
    async function workspace(s: ReturnType<typeof setup>, running = false) {
      const id = randomUUID();
      await seedUser(db, id);
      await s.svc.ensure(id);
      if (!running) await s.svc.suspend(id, "idle");
      return id;
    }

    const at = (id: string, rest = "") => `/api/admin/workspaces/${id}${rest}`;

    /** The newest service row and the newest admin row for this workspace. */
    async function rows(service: string, adminAction: string) {
      const svcRow = await lastAuditOf(db, service);
      const adminRow = await lastAuditOf(db, adminAction);
      return { svcRow, adminRow };
    }

    test("GET lists each workspace and the settings", async () => {
      const s = setup();
      const id = await workspace(s);
      const r = await s.call("GET", "/api/admin/workspaces");
      expect(r.status).toBe(200);
      const body = await json(r);
      expect(body.settings).toEqual({ idleMinutes: 30, maxRunning: 3 });
      expect(
        body.workspaces.find((w: { userId: string }) => w.userId === id),
      ).toMatchObject({
        userId: id,
        email: `${id}@x.test`,
        slug: slugFor(id),
        state: "suspended",
        idleMinutes: 30,
      });
    });

    test("POST resume starts a suspended workspace and writes both audit rows", async () => {
      const s = setup();
      const id = await workspace(s);
      const r = await s.call("POST", at(id, "/resume"), {});
      expect(r.status).toBe(200);
      expect(await json(r)).toEqual({ state: "starting" });
      expect((await rowOf(id))?.mode).toBe("running");
      const { svcRow, adminRow } = await rows(
        "workspace.resumed",
        "admin.workspace.resumed",
      );
      expect(svcRow).toMatchObject({ actorKind: "system", targetId: id });
      expect(adminRow).toMatchObject({
        actorSub: U1,
        actorKind: "user",
        targetType: "workspace",
        targetId: id,
        result: "ok",
      });
    });

    test("POST resume answers 409 full when no slot is free", async () => {
      const s = setup({ admit: async () => "full" });
      const id = await workspace(s);
      const r = await s.call("POST", at(id, "/resume"), {});
      expect(r.status).toBe(409);
      expect(await json(r)).toEqual({ error: "full" });
      expect((await rowOf(id))?.mode).toBe("suspended");
      expect(await lastAuditOf(db, "admin.workspace.resumed")).toMatchObject({
        targetId: id,
        result: "error",
        after: { error: "full" },
      });
    });

    test("POST resume passes a P5 refusal and the quota refusal through", async () => {
      for (const [arm, status, code] of [
        [
          (s: ReturnType<typeof setup>) => {
            s.p5.refusal = new SeatLimitError();
          },
          403,
          "seat_limit_pending_d7",
        ],
        [
          (s: ReturnType<typeof setup>) => {
            s.kube.claimError = new HttpError(409, "workspace_quota_exceeded");
          },
          409,
          "workspace_quota_exceeded",
        ],
      ] as const) {
        const s = setup();
        const id = await workspace(s);
        arm(s);
        const r = await s.call("POST", at(id, "/resume"), {});
        expect([code, r.status]).toEqual([code, status]);
        expect(await json(r)).toEqual({ error: code });
        expect((await rowOf(id))?.mode).toBe("suspended");
      }
    });

    test("POST suspend stops a running workspace and writes both audit rows", async () => {
      const s = setup();
      const id = await workspace(s, true);
      const r = await s.call("POST", at(id, "/suspend"), {});
      expect(r.status).toBe(204);
      expect((await rowOf(id))?.mode).toBe("suspended");
      const { svcRow, adminRow } = await rows(
        "workspace.suspended",
        "admin.workspace.suspended",
      );
      expect(svcRow).toMatchObject({
        actorKind: "system",
        targetId: id,
        after: { reason: "admin" },
      });
      expect(adminRow).toMatchObject({ actorSub: U1, targetId: id });
    });

    test("PATCH sets the idle minutes, 5..1440, and audits the change", async () => {
      const s = setup();
      const id = await workspace(s);
      for (const bad of [
        { idleMinutes: 4 },
        { idleMinutes: 1441 },
        { idleMinutes: 7.5 },
        { idleMinutes: "60" },
        {},
      ]) {
        const r = await s.call("PATCH", at(id), bad);
        expect([bad, r.status]).toEqual([bad, 400]);
        expect((await json(r)).error).toBe("invalid_request");
      }
      expect((await rowOf(id))?.idle_minutes).toBe(30);
      const r = await s.call("PATCH", at(id), { idleMinutes: 90 });
      expect(r.status).toBe(200);
      expect((await rowOf(id))?.idle_minutes).toBe(90);
      expect(
        await lastAuditOf(db, "admin.workspace.idle_changed"),
      ).toMatchObject({
        actorSub: U1,
        targetId: id,
        before: { idleMinutes: 30 },
        after: { idleMinutes: 90 },
        result: "ok",
      });
    });

    test("DELETE without purge removes the address and keeps the row", async () => {
      const s = setup();
      const id = await workspace(s, true);
      const r = await s.call("DELETE", at(id), { purge: false });
      expect(r.status).toBe(204);
      expect((await rowOf(id))?.mode).toBe("suspended");
      const { svcRow, adminRow } = await rows(
        "workspace.removed",
        "admin.workspace.removed",
      );
      expect(svcRow).toMatchObject({
        actorKind: "system",
        targetId: id,
        after: { reason: "remove" },
      });
      expect(adminRow).toMatchObject({
        actorSub: U1,
        targetId: id,
        after: { purge: false },
      });
    });

    test("DELETE with purge needs confirm equal to the slug", async () => {
      const s = setup();
      const id = await workspace(s);
      for (const body of [
        { purge: true },
        { purge: true, confirm: "ws-wrong" },
      ]) {
        const before = await auditCount(db);
        s.kube.calls.length = 0;
        const r = await s.call("DELETE", at(id), body);
        expect(r.status).toBe(400);
        expect(await json(r)).toEqual({ error: "confirm_required" });
        expect(s.kube.calls).toEqual([]);
        expect(await auditCount(db)).toBe(before);
        expect(await rowOf(id)).toBeDefined();
      }
      const r = await s.call("DELETE", at(id), {
        purge: true,
        confirm: slugFor(id),
      });
      expect(r.status).toBe(204);
      expect(await rowOf(id)).toBeUndefined();
      expect(await lastAuditOf(db, "admin.workspace.removed")).toMatchObject({
        targetId: id,
        after: { purge: true },
      });
    });

    test("unknown userId is 404 on every write route", async () => {
      const s = setup();
      const id = randomUUID();
      for (const [method, path, body] of [
        ["POST", at(id, "/resume"), {}],
        ["POST", at(id, "/suspend"), {}],
        ["PATCH", at(id), { idleMinutes: 60 }],
        ["DELETE", at(id), { purge: false }],
      ] as const) {
        const r = await s.call(method, path, body);
        expect([path, r.status]).toEqual([path, 404]);
        expect(await json(r)).toEqual({ error: "not_found" });
      }
      expect(s.kube.calls).toEqual([]);
    });

    const ROUTES = [
      ["GET", "/api/admin/workspaces", undefined],
      ["POST", at(U2, "/resume"), {}],
      ["POST", at(U2, "/suspend"), {}],
      ["PATCH", at(U2), { idleMinutes: 60 }],
      ["DELETE", at(U2), { purge: false }],
    ] as const;

    test("503 workspaces_not_configured without deps.workspaces", async () => {
      const s = setup({ noService: true });
      for (const [method, path, body] of ROUTES) {
        const r = await s.call(method, path, body);
        expect([method, path, r.status]).toEqual([method, path, 503]);
        expect(await json(r)).toEqual({ error: "workspaces_not_configured" });
      }
    });

    test("non-admin gets 403", async () => {
      const s = setup();
      for (const [method, path, body] of ROUTES) {
        const none = await request(s.app, method, path, { host: ADMIN, body });
        expect([method, path, none.status]).toEqual([method, path, 401]);
        const r = await s.call(method, path, body, member);
        expect([method, path, r.status]).toEqual([method, path, 403]);
      }
      expect(s.kube.calls).toEqual([]);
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
