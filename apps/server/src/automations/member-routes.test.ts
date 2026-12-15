import { randomUUID } from "node:crypto";
import { accepts } from "@open-cowork/contract";
import { testAutomationsConfig } from "@open-cowork/core/testing";
import { beforeAll, beforeEach, expect, test, vi } from "vitest";
import { createApp } from "../http/app.js";
import {
  createDesktopSessionRow,
  PUBLIC,
  seedUser,
  U1,
  U2,
} from "../testing/identity.js";
import {
  FakeAutomationCluster,
  forEachServerEngine,
  makeTestDeps,
  request,
} from "../testing/kit.js";
import { fakeModels } from "../testing/workspaces.js";
import { objectName } from "./render.js";
import type { AutomationInput } from "./schema.js";
import { type Actor, AutomationService } from "./service.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

const admin: Actor = { userId: U1 };

const input = (over: Partial<AutomationInput> = {}): AutomationInput => ({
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
  "member automation routes",
  ({ db, deps: kitDeps, clock }) => {
    let u1: string;
    let u2: string;
    beforeAll(async () => {
      await seedUser(db, U1);
      await seedUser(db, U2);
      u1 = await createDesktopSessionRow(db, U1);
      u2 = await createDesktopSessionRow(db, U2);
    });
    beforeEach(async () => {
      await db.kysely.deleteFrom("app.automations").execute();
    });

    function setup(on = true) {
      const cluster = new FakeAutomationCluster();
      const config = { ...kitDeps.config, automations: testAutomationsConfig };
      const deps = makeTestDeps({ db, config }, { now: clock.now });
      const service = new AutomationService({
        db,
        config,
        cluster,
        keys: fakeModels().models.keys,
        offered: async () => ["m1"],
        now: clock.now,
        log: () => {},
      });
      if (on) deps.automations = { service, cluster };
      const app = createApp(deps);
      const get = (path: string, bearer?: string) =>
        request(app, "GET", path, { host: PUBLIC, bearer });
      return { cluster, service, get };
    }

    test("list_returns_only_the_callers_automations", async () => {
      const s = setup();
      await s.service.create(input(), admin);
      await s.service.create(input(), admin);
      await s.service.create(input({ ownerUserId: U2 }), admin);
      const r = await s.get("/v1/automations?limit=100", u1);
      expect(r.status).toBe(200);
      const body = await json(r);
      expect(body.items).toHaveLength(2);
      expect(body.nextCursor).toBeNull();
      expect(accepts.automationList(body)).toBe(true);
      expect(
        body.items.every(
          (i: { automation: { ownerMemberId: string } }) =>
            i.automation.ownerMemberId === U1,
        ),
      ).toBe(true);
    });

    test("list_makes_one_job_list_call", async () => {
      const s = setup();
      for (let i = 0; i < 3; i++) await s.service.create(input(), admin);
      const owner = vi.spyOn(s.cluster, "listOwnerJobs");
      const perAutomation = vi.spyOn(s.cluster, "listJobs");
      expect((await s.get("/v1/automations", u1)).status).toBe(200);
      expect(owner).toHaveBeenCalledTimes(1);
      expect(perAutomation).not.toHaveBeenCalled();
    });

    test("list_carries_the_latest_run", async () => {
      const s = setup();
      const v = await s.service.create(input(), admin);
      const job = s.cluster.runScheduled(objectName(await s.service.row(v.id)));
      const at = new Date(clock.now());
      job.status = {
        startTime: at,
        conditions: [
          { type: "Failed", status: "True", lastTransitionTime: at },
        ],
      };
      const body = await json(await s.get("/v1/automations", u1));
      expect(accepts.automationList(body)).toBe(true);
      expect(body.items[0].latestRun.status).toBe("failed");
      expect(typeof body.items[0].latestRun.finishedAt).toBe("number");
    });

    test("a_hidden_row_is_404_on_every_route", async () => {
      const s = setup();
      const hidden = await s.service.create(
        input({ schedule: "*/30 9-17 * * 1-5" }),
        admin,
      );
      const weekly = await s.service.create(
        input({ schedule: "0 9 * * 1-5" }),
        admin,
      );
      const body = await json(await s.get("/v1/automations", u1));
      expect(
        body.items.map((i: { automation: { id: string } }) => i.automation.id),
      ).toEqual([weekly.id]);
      expect(body.items[0].revision.schedule).toMatchObject({
        kind: "weekly",
        daysOfWeek: [1, 2, 3, 4, 5],
      });
      const r = await s.get(`/v1/automations/${hidden.id}`, u1);
      expect(r.status).toBe(404);
      expect(await json(r)).toEqual({ error: "not_found" });
    });

    test("get_returns_the_detail", async () => {
      const s = setup();
      const v = await s.service.create(input(), admin);
      const r = await s.get(`/v1/automations/${v.id}`, u1);
      expect(r.status).toBe(200);
      const body = await json(r);
      expect(accepts.automationDetail(body)).toBe(true);
      expect(body.automation.id).toBe(v.id);
    });

    test("another_users_id_is_404_not_403", async () => {
      const s = setup();
      const v = await s.service.create(input(), admin);
      for (const id of [v.id, randomUUID(), "x"]) {
        const r = await s.get(`/v1/automations/${id}`, u2);
        expect(r.status).toBe(404);
        expect(await json(r)).toEqual({ error: "not_found" });
      }
    });

    test("routes_answer_503_when_automations_are_off", async () => {
      // With automations off deps carries no cluster, so a 503 here can make no cluster call.
      const s = setup(false);
      for (const path of [
        "/v1/automations",
        `/v1/automations/${randomUUID()}`,
      ]) {
        const r = await s.get(path, u1);
        expect(r.status).toBe(503);
        expect(await json(r)).toEqual({ error: "automations_not_configured" });
        expect((await s.get(path)).status).toBe(401);
      }
    });
  },
);
