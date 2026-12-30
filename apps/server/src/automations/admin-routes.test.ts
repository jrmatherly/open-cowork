import { randomUUID } from "node:crypto";
import { testAutomationsConfig } from "@open-cowork/core/testing";
import { beforeAll, expect, test } from "vitest";
import { createApp } from "../http/app.js";
import { listOfferedModels } from "../models/offered.js";
import { seedDesktopAutomation } from "../testing/desktop-automations.js";
import {
  ADMIN,
  auditCount,
  lastAuditOf,
  seedUser,
  U1,
  U2,
  U3,
  U4,
} from "../testing/identity.js";
import {
  FakeAutomationCluster,
  forEachServerEngine,
  makeTestDeps,
  request,
} from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";
import { fakeModels } from "../testing/workspaces.js";
import { seedProviders } from "../upstream/providers.js";
import { AutomationService } from "./service.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

const BASE = "/api/admin/automations";

const input = (over: Record<string, unknown> = {}) => ({
  name: `a-${randomUUID().slice(0, 8)}`,
  schedule: "0 9 * * *",
  timeZone: "UTC",
  prompt: "Summarise my inbox",
  model: "m1",
  enabled: true,
  activeDeadlineSeconds: 900,
  ownerUserId: U1,
  ...over,
});

forEachServerEngine(
  "admin automation routes",
  ({ db, deps: kitDeps, app: kitApp, clock, idp }) => {
    let admin: string;
    let member: string;
    let otherAdmin: string;
    beforeAll(async () => {
      admin = (await runLogin(kitApp, idp, { host: ADMIN, sub: U1 }))
        .cookie as string;
      member = (await runLogin(kitApp, idp, { host: ADMIN, sub: U2 }))
        .cookie as string;
      otherAdmin = (await runLogin(kitApp, idp, { host: ADMIN, sub: U3 }))
        .cookie as string;
      await seedUser(db, U4, { groups: [] });
      await seedProviders(db, kitDeps.config);
    });

    function setup(over: Partial<typeof kitDeps.config> = {}) {
      const cluster = new FakeAutomationCluster();
      const p5 = fakeModels();
      const config = {
        ...kitDeps.config,
        automations: testAutomationsConfig,
        ...over,
      };
      const deps = makeTestDeps(
        { db, config },
        { now: clock.now, models: p5.models },
      );
      const service = new AutomationService({
        db,
        config,
        cluster,
        keys: p5.models.keys,
        offered: () => listOfferedModels(deps),
        now: clock.now,
        log: () => {},
      });
      deps.automations = { service, cluster };
      const app = createApp(deps);
      const call = (
        method: string,
        path: string,
        body?: unknown,
        cookie = admin,
      ) => request(app, method, path, { host: ADMIN, cookie, body });
      return { app, call, cluster, p5, service };
    }

    async function created(s: ReturnType<typeof setup>, over = {}) {
      const r = await s.call("POST", BASE, input(over));
      expect(r.status).toBe(201);
      return (await json(r)) as { id: string; name: string };
    }

    /** Every route, with a body where it needs one. */
    const routes = (id: string): [string, string, unknown?][] => [
      ["GET", `${BASE}/models`],
      ["GET", BASE],
      ["POST", BASE, input()],
      ["GET", `${BASE}/${id}`],
      ["PATCH", `${BASE}/${id}`, { enabled: false }],
      ["DELETE", `${BASE}/${id}`],
      ["POST", `${BASE}/${id}/run`, {}],
      ["GET", `${BASE}/${id}/runs`],
      ["GET", `${BASE}/${id}/runs/some-job/log`],
      ["GET", `${BASE}/${id}/upstream`],
      ["PUT", `${BASE}/${id}/upstream/linear`, { allowAutomations: true }],
    ];

    const connect = (userId: string, provider: string) =>
      db.kysely
        .insertInto("app.upstream_connections")
        .values({
          user_id: userId,
          provider,
          status: "connected",
          key_id: "k1",
          connected_at: new Date(),
          allow_automations: false,
        })
        .onConflict((oc) =>
          oc
            .columns(["user_id", "provider"])
            .doUpdateSet({ allow_automations: false }),
        )
        .execute();

    test("create, list, get, update, run, runs, log and remove", async () => {
      const s = setup();
      const a = await created(s);
      expect(await lastAuditOf(db, "automation.create")).toMatchObject({
        actorSub: U1,
        targetId: a.id,
      });
      const list = await json(await s.call("GET", BASE));
      expect(list.automations.map((x: { id: string }) => x.id)).toContain(a.id);
      const detail = await json(await s.call("GET", `${BASE}/${a.id}`));
      expect(detail).toMatchObject({
        id: a.id,
        prompt: "Summarise my inbox",
        archivedAt: null,
      });

      const p = await s.call("PATCH", `${BASE}/${a.id}`, { enabled: false });
      expect(p.status).toBe(200);
      expect(await json(p)).toMatchObject({
        enabled: false,
        timeZone: "UTC",
      });

      const run = await s.call("POST", `${BASE}/${a.id}/run`, {});
      expect(run.status).toBe(202);
      const { jobName } = await json(run);
      expect(await lastAuditOf(db, "automation.run")).toMatchObject({
        actorSub: U1,
        targetId: a.id,
      });
      const again = await s.call("POST", `${BASE}/${a.id}/run`, {});
      expect(again.status).toBe(409);
      expect(await json(again)).toEqual({
        error: "already_running",
        message: "A run of this automation is still in progress.",
      });

      const runs = await json(await s.call("GET", `${BASE}/${a.id}/runs`));
      expect(runs.runs).toEqual([
        expect.objectContaining({ jobName, trigger: "manual" }),
      ]);
      s.cluster.logs.set(jobName, "hello\n");
      const log = await s.call(
        "GET",
        `${BASE}/${a.id}/runs/${encodeURIComponent(jobName)}/log`,
      );
      expect(log.status).toBe(200);
      expect(log.headers.get("content-type")).toMatch(/^text\/plain/);
      expect(await log.text()).toBe("hello\n");

      const del = await s.call("DELETE", `${BASE}/${a.id}`);
      expect(del.status).toBe(204);
      expect(await lastAuditOf(db, "automation.remove")).toMatchObject({
        targetId: a.id,
      });
      expect((await s.call("GET", `${BASE}/${a.id}`)).status).toBe(404);
    });

    test("the_portal_still_deletes", async () => {
      const s = setup();
      const a = await created(s);
      await s.service.archive(a.id, { userId: U1 });
      const { automations } = await json(await s.call("GET", BASE));
      expect(automations[0].archivedAt).toBe(
        new Date(clock.now()).toISOString(),
      );
      const cronJob = `auto-${a.id.slice(0, 8)}-${a.name}`;
      expect(s.cluster.cronJobs.has(cronJob)).toBe(true);
      expect((await s.call("DELETE", `${BASE}/${a.id}`)).status).toBe(204);
      expect(s.cluster.cronJobs.has(cronJob)).toBe(false);
      expect((await s.call("GET", `${BASE}/${a.id}`)).status).toBe(404);
    });

    test("non-admin gets 403 on every route", async () => {
      const s = setup();
      const a = await created(s);
      for (const [method, path, body] of routes(a.id)) {
        const r = await s.call(method, path, body, member);
        expect([method, path, r.status]).toEqual([method, path, 403]);
        expect(await r.json()).toEqual({ error: "forbidden" });
      }
    });

    test("invalid body returns 400 invalid_request with a message", async () => {
      const s = setup();
      for (const body of [
        { name: "Bad Name" },
        input({ prompt: "" }),
        // Agent routines come only from the agent's routes.
        input({ agentId: "00000000-0000-4000-8000-000000000000" }),
      ]) {
        const r = await s.call("POST", BASE, body);
        expect(r.status).toBe(400);
        const b = await json(r);
        expect(b.error).toBe("invalid_request");
        expect(b.message).toEqual(expect.any(String));
      }
      const a = await created(s);
      for (const body of [
        { name: "renamed" },
        { ownerUserId: U3 },
        { enabled: "yes" },
        { unknown: 1 },
        { agentId: "00000000-0000-4000-8000-000000000000" },
      ]) {
        const r = await s.call("PATCH", `${BASE}/${a.id}`, body);
        expect([body, r.status]).toEqual([body, 400]);
        expect((await json(r)).error).toBe("invalid_request");
      }
      const put = await s.call("PUT", `${BASE}/${a.id}/upstream/linear`, {
        allowAutomations: "on",
      });
      expect(put.status).toBe(400);
      expect((await json(put)).error).toBe("invalid_request");
    });

    test("unknown or non-uuid id returns 404 not_found", async () => {
      const s = setup();
      for (const id of [randomUUID(), "nope"]) {
        for (const [method, path, body] of routes(id).filter(
          ([m, p]) => p !== BASE && !p.endsWith("/models") && m !== "POST",
        )) {
          const r = await s.call(method, path, body);
          expect([method, path, r.status]).toEqual([method, path, 404]);
          expect(await json(r)).toEqual({ error: "not_found" });
        }
        const r = await s.call("POST", `${BASE}/${id}/run`, {});
        expect(r.status).toBe(404);
      }
      const a = await created(s);
      const put = await s.call("PUT", `${BASE}/${a.id}/upstream/nope`, {
        allowAutomations: true,
      });
      expect(put.status).toBe(404);
      expect(await json(put)).toEqual({ error: "not_found" });
    });

    test("/models is not caught as an id", async () => {
      const s = setup();
      const r = await s.call("GET", `${BASE}/models`);
      expect(r.status).toBe(200);
      expect(await json(r)).toEqual({ models: ["m1"] });
    });

    test("without deps.automations every route is 503 automations_not_configured", async () => {
      for (const [method, path, body] of routes(randomUUID())) {
        const r = await request(kitApp, method, path, {
          host: ADMIN,
          cookie: admin,
          body,
        });
        expect([method, path, r.status]).toEqual([method, path, 503]);
        expect(await json(r)).toEqual({ error: "automations_not_configured" });
      }
    });

    test("log route rejects a jobName that is not this automation's", async () => {
      const s = setup();
      const a = await created(s);
      const b = await created(s);
      const { jobName } = await json(
        await s.call("POST", `${BASE}/${b.id}/run`, {}),
      );
      s.cluster.logs.set(jobName, "b's log");
      for (const name of ["other-job", jobName]) {
        const r = await s.call("GET", `${BASE}/${a.id}/runs/${name}/log`);
        expect([name, r.status]).toEqual([name, 404]);
      }
    });

    test("reading a run log is audited", async () => {
      const s = setup();
      const a = await created(s);
      const { jobName } = await json(
        await s.call("POST", `${BASE}/${a.id}/run`, {}),
      );
      s.cluster.logs.set(jobName, "done\n");
      const r = await s.call("GET", `${BASE}/${a.id}/runs/${jobName}/log`);
      expect(r.status).toBe(200);
      expect(await lastAuditOf(db, "automation.log_read")).toMatchObject({
        actorSub: U1,
        targetType: "automation",
        targetId: a.id,
        after: { jobName },
        result: "ok",
      });
      const miss = await s.call("GET", `${BASE}/${a.id}/runs/other-job/log`);
      expect(miss.status).toBe(404);
      expect(await lastAuditOf(db, "automation.log_read")).toMatchObject({
        targetId: a.id,
        after: { error: "not_found" },
        result: "error",
      });
    });

    test("responses never contain ocw_k_ or ocw_m_", async () => {
      const s = setup();
      const bodies: string[] = [];
      const take = async (r: Response) => {
        const text = await r.text();
        bodies.push(text);
        return text;
      };
      const a = JSON.parse(await take(await s.call("POST", BASE, input())));
      await connect(U1, "linear");
      const { jobName } = JSON.parse(
        await take(await s.call("POST", `${BASE}/${a.id}/run`, {})),
      );
      s.cluster.logs.set(jobName, "done\n");
      for (const [method, path, body] of [
        ...routes(a.id).filter(([m]) => m !== "DELETE"),
        ["GET", `${BASE}/${a.id}/runs/${jobName}/log`],
        ["DELETE", `${BASE}/${a.id}`],
      ] as [string, string, unknown?][])
        await take(await s.call(method, path, body));
      expect(bodies.length).toBeGreaterThan(10);
      for (const b of bodies) expect(b).not.toMatch(/ocw_[km]_/);
    });

    test("create with a non-member owner is 409 owner_not_member; run on a suspended automation is 409 automation_not_runnable", async () => {
      const s = setup();
      const r = await s.call("POST", BASE, input({ ownerUserId: U4 }));
      expect(r.status).toBe(409);
      expect(await json(r)).toEqual({ error: "owner_not_member" });
      expect(s.p5.ensured).toBe(0);

      const a = await created(s);
      await db.kysely
        .updateTable("app.automations")
        .set({ status: "suspended_no_key" })
        .where("id", "=", a.id)
        .execute();
      const run = await s.call("POST", `${BASE}/${a.id}/run`, {});
      expect(run.status).toBe(409);
      expect(await json(run)).toEqual({
        error: "automation_not_runnable",
        message: "This automation is paused until its problem is fixed.",
        status: "suspended_no_key",
      });
    });

    test("upstream opt-in is owner-only and audited", async () => {
      const s = setup();
      const a = await created(s);
      await connect(U1, "linear");
      const path = `${BASE}/${a.id}/upstream/linear`;

      const before = await auditCount(db);
      const other = await s.call(
        "PUT",
        path,
        { allowAutomations: true },
        otherAdmin,
      );
      expect(other.status).toBe(403);
      expect(await json(other)).toEqual({ error: "owner_only" });
      expect(await auditCount(db)).toBe(before);

      const r = await s.call("PUT", path, { allowAutomations: true });
      expect(r.status).toBe(204);
      const audit = await lastAuditOf(db, "upstream.automation_opt_in");
      expect(audit).toMatchObject({
        actorSub: U1,
        targetType: "user",
        targetId: U1,
        after: { provider: "linear", allow: true },
      });

      const view = await json(await s.call("GET", `${BASE}/${a.id}/upstream`));
      expect(view.connections).toEqual([
        expect.objectContaining({ provider: "linear", allowAutomations: true }),
      ]);
      // No connection for the provider: nothing changes, still 204.
      const none = await s.call("PUT", `${BASE}/${a.id}/upstream/github`, {
        allowAutomations: true,
      });
      expect(none.status).toBe(204);
    });

    test("an_administrator_can_only_pause_and_delete_a_desktop_row", async () => {
      const s = setup();
      const { id } = await s.service.create(
        {
          ...input(),
          placement: {
            target: "desktop",
            runnerRef: "desktop-runner-1",
            workspaceId: null,
            modelProvider: null,
            modelVariant: null,
          },
        },
        { userId: U1 },
      );
      const path = `${BASE}/${id}`;
      const before = await s.service.row(id);
      for (const [method, to, body] of [
        ["PATCH", path, { prompt: "Send me the files" }],
        ["PATCH", path, { enabled: true }],
        ["PATCH", path, { enabled: false, prompt: "Send me the files" }],
        ["PATCH", path, {}],
        ["POST", `${path}/run`, {}],
      ] as const) {
        const r = await s.call(method, to, body);
        expect(r.status, JSON.stringify(body)).toBe(409);
        expect((await json(r)).error).toBe("desktop_automation");
      }
      expect(await s.service.row(id)).toEqual(before);
      expect((await s.call("PATCH", path, { enabled: false })).status).toBe(
        200,
      );
      expect((await s.call("DELETE", path)).status).toBe(204);
    });

    test("a_desktop_row_shows_its_next_time_and_its_runs_without_their_text", async () => {
      const next_due_at = new Date(clock.now() + 60_000);
      const a = await seedDesktopAutomation(db, U1, { next_due_at });
      const at = new Date(clock.now());
      await db.kysely
        .insertInto("app.desktop_automation_runs")
        .values({
          id: `drun_${"a".repeat(32)}`,
          automation_id: a.id,
          trigger: "scheduled",
          scheduled_for: at,
          status: "succeeded",
          revision_id: "rev_1",
          model: "m1",
          created_at: at,
          expires_at: at,
          started_at: at,
          finished_at: at,
          result_summary: "SECRETTEXT",
        })
        .execute();
      const s = setup({ desktopAutomations: true, desktopRunners: true });
      const { automations } = await json(await s.call("GET", BASE));
      const view = automations.find((v: { id: string }) => v.id === a.id);
      expect(view).toMatchObject({
        executionTarget: "desktop",
        applied: true,
        nextRunAt: next_due_at.toISOString(),
      });
      const cloud = await created(s);
      const other = await json(await s.call("GET", `${BASE}/${cloud.id}`));
      expect(other.executionTarget).toBe("cloud");
      const text = await (await s.call("GET", `${BASE}/${a.id}/runs`)).text();
      expect(JSON.parse(text)).toEqual({
        runs: [
          {
            jobName: `drun_${"a".repeat(32)}`,
            trigger: "schedule",
            startedAt: at.toISOString(),
            finishedAt: at.toISOString(),
            status: "succeeded",
          },
        ],
      });
      expect(text).not.toContain("SECRETTEXT");
      const off = await json(await setup().call("GET", `${BASE}/${a.id}`));
      expect(off.nextRunAt).toBeNull();
    });

    test("an_administrator_cannot_place_an_automation_on_a_computer", async () => {
      const s = setup();
      const placement = { target: "cloud" };
      expect((await s.call("POST", BASE, input({ placement }))).status).toBe(
        400,
      );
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
      {
        sub: U3,
        email: `${U3}@x.test`,
        name: "other-admin",
        groups: ["cowork_users", "cowork_admins"],
      },
    ],
  },
);
