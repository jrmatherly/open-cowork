import { randomUUID } from "node:crypto";
import {
  accepts,
  createCloudAutomationSchema,
  updateAutomationSchema,
} from "@open-cowork/contract";
import { testAutomationsConfig } from "@open-cowork/core/testing";
import { beforeAll, beforeEach, expect, test, vi } from "vitest";
import { createApp } from "../http/app.js";
import {
  auditCount,
  createDesktopSessionRow,
  lastAudit,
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
import { memberName } from "./member-routes.js";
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

const M1 = { providerId: "lpr_ocw_llms", modelId: "m1", variant: null };
const CLOUD_DEFAULT = {
  providerId: "openwork-cloud",
  modelId: "default",
  variant: null,
};
const DAILY_9 = { kind: "daily", timezone: "UTC", hour: 9, minute: 0 };

// biome-ignore lint/suspicious/noExplicitAny: bodies the client could send, valid or not.
const cloudBody = (over: Record<string, any> = {}) => ({
  name: "Morning brief",
  schedule: DAILY_9,
  action: { kind: "agent", instructions: "Summarise my inbox", model: M1 },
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

    function setup(on = true, limitPerUser = 10) {
      const cluster = new FakeAutomationCluster();
      const config = {
        ...kitDeps.config,
        automations: { ...testAutomationsConfig, limitPerUser },
      };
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
      const call = (
        method: string,
        path: string,
        body?: unknown,
        bearer = u1,
      ) => request(app, method, path, { host: PUBLIC, bearer, body });
      const row = (id: string) =>
        db.kysely
          .selectFrom("app.automations")
          .selectAll()
          .where("id", "=", id)
          .executeTakeFirstOrThrow();
      const anon = (method: string, path: string, body?: unknown) =>
        request(app, method, path, { host: PUBLIC, body });
      return { cluster, service, get, call, anon, row };
    }

    const rowCount = async () =>
      (await db.kysely.selectFrom("app.automations").select("id").execute())
        .length;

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
      for (const [method, path, body] of [
        ["GET", `/v1/automations/${hidden.id}`],
        ["PATCH", `/v1/automations/${hidden.id}`, { name: "Renamed" }],
        ["POST", `/v1/automations/${hidden.id}/activate`],
        ["POST", `/v1/automations/${hidden.id}/deactivate`],
        ["DELETE", `/v1/automations/${hidden.id}`],
      ] as const) {
        const r = await s.call(method, path, body);
        expect([method, path, r.status]).toEqual([method, path, 404]);
        expect(await json(r)).toEqual({ error: "not_found" });
      }
      expect((await s.row(hidden.id)).archived_at).toBeNull();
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
      const id = randomUUID();
      for (const [method, path, body] of [
        ["GET", "/v1/automations"],
        ["GET", `/v1/automations/${id}`],
        ["POST", "/v1/cloud-automations", cloudBody()],
        ["PATCH", `/v1/automations/${id}`, { name: "x" }],
        ["POST", `/v1/automations/${id}/activate`],
        ["POST", `/v1/automations/${id}/deactivate`],
        ["DELETE", `/v1/automations/${id}`],
      ] as const) {
        const r = await s.call(method, path, body);
        expect([method, path, r.status]).toEqual([method, path, 503]);
        expect(await json(r)).toEqual({ error: "automations_not_configured" });
        expect((await s.anon(method, path, body)).status).toBe(401);
      }
    });

    const create = async (
      s: ReturnType<typeof setup>,
      body: unknown = cloudBody(),
      bearer = u1,
    ) => s.call("POST", "/v1/cloud-automations", body, bearer);

    const createdId = async (s: ReturnType<typeof setup>) => {
      const r = await create(s);
      expect(r.status).toBe(201);
      return (await json(r)).automation.id as string;
    };

    test("create_makes_an_active_cloud_automation", async () => {
      const s = setup();
      const sent = cloudBody();
      expect(createCloudAutomationSchema.safeParse(sent).success).toBe(true);
      const r = await create(s, sent);
      expect(r.status).toBe(201);
      const body = await json(r);
      expect(accepts.automationDetail(body)).toBe(true);
      expect(body.automation).toMatchObject({
        name: "Morning brief",
        state: "active",
        ownerMemberId: U1,
      });
      const row = await s.row(body.automation.id);
      expect(row).toMatchObject({
        created_by: U1,
        cron: "0 9 * * *",
        tz: "UTC",
        model: "m1",
        title: "Morning brief",
        active_deadline_seconds: 900,
        enabled: true,
      });
      expect(row.name).toMatch(/^morning-brief-[a-z0-9]{6}$/);
      expect(s.cluster.cronJobs.has(objectName(row))).toBe(true);
      expect(await lastAudit(db)).toMatchObject({
        action: "automation.create",
        actorSub: U1,
        targetId: row.id,
      });
    });

    test("the_cloud_default_model_is_refused", async () => {
      const s = setup();
      const r = await create(
        s,
        cloudBody({
          action: {
            kind: "agent",
            instructions: "Summarise my inbox",
            model: CLOUD_DEFAULT,
          },
        }),
      );
      expect(r.status).toBe(400);
      expect(await json(r)).toEqual({
        error: "invalid_request",
        message: "Pick a model for this automation.",
      });
      expect(await rowCount()).toBe(0);
      const id = await createdId(s);
      const p = await s.call("PATCH", `/v1/automations/${id}`, {
        model: CLOUD_DEFAULT,
      });
      expect(p.status).toBe(400);
      expect(await json(p)).toEqual({
        error: "invalid_request",
        message: "Pick a model for this automation.",
      });
      expect((await s.row(id)).model).toBe("m1");
    });

    test("create_accepts_any_title", async () => {
      const s = setup();
      const zh = await create(s, cloudBody({ name: "日报" }));
      expect(zh.status).toBe(201);
      const zhBody = await json(zh);
      expect(zhBody.automation.name).toBe("日报");
      expect((await s.row(zhBody.automation.id)).name).toMatch(
        /^automation-[a-z0-9]{6}$/,
      );
      const long = "Ab ".repeat(40);
      const l = await create(s, cloudBody({ name: long }));
      expect(l.status).toBe(201);
      expect((await s.row((await json(l)).automation.id)).name).toMatch(
        /^[a-z0-9]([a-z0-9-]{0,36}[a-z0-9])?$/,
      );
      expect((await create(s)).status).toBe(201);
      expect((await create(s)).status).toBe(201);
      expect(await rowCount()).toBe(4);
    });

    test("memberName_always_fits_the_name_pattern", () => {
      for (const [title, name] of [
        ["Morning brief", "morning-brief-abc123"],
        ["  --Hello,  World!--  ", "hello-world-abc123"],
        ["日报", "automation-abc123"],
        [`${"x".repeat(30)} y`, `${"x".repeat(30)}-abc123`],
        ["!!!", "automation-abc123"],
      ] as const)
        expect(memberName(title, "abc123")).toBe(name);
      expect(memberName("a".repeat(120), "abc123")).toHaveLength(38);
    });

    test("create_refuses_what_it_cannot_run", async () => {
      const s = setup();
      const agent = (over: Record<string, unknown>) => ({
        action: {
          kind: "agent",
          instructions: "Summarise my inbox",
          model: M1,
          ...over,
        },
      });
      for (const [label, body] of [
        [
          "once",
          cloudBody({ schedule: { kind: "once", timezone: "UTC", at: 1 } }),
        ],
        [
          "saved_script",
          cloudBody({
            action: {
              kind: "saved_script",
              script: {
                pluginId: "p",
                configObjectId: "c",
                configObjectVersionId: "v",
              },
            },
          }),
        ],
        [
          "not offered",
          cloudBody(agent({ model: { ...M1, modelId: "nope" } })),
        ],
        ["too long", cloudBody(agent({ instructions: "x".repeat(16_001) }))],
        ["blank", cloudBody(agent({ instructions: "   " }))],
        ["utc", cloudBody({ schedule: { ...DAILY_9, timezone: "utc" } })],
        ["unknown key", cloudBody({ executionTarget: "cloud", extra: 1 })],
      ] as const) {
        const r = await create(s, body);
        expect([label, r.status]).toEqual([label, 400]);
        const b = await json(r);
        expect(b.error).toBe("invalid_request");
        expect(b.message.length, label).toBeGreaterThan(0);
      }
      expect(await rowCount()).toBe(0);
      const messages = async (body: unknown) =>
        (await json(await create(s, body))).message;
      expect(await messages(cloudBody({ schedule: { kind: "event" } }))).toBe(
        "This server runs daily, weekly and every-few-hours schedules only.",
      );
      expect(
        await messages(
          cloudBody({
            action: { kind: "saved_script", script: {} },
          }),
        ),
      ).toBe("Saved-script automations aren't available on this server.");
      expect(
        await messages(cloudBody(agent({ instructions: "x".repeat(16_001) }))),
      ).toBe("Instructions can be at most 16,000 characters.");
    });

    test("the_limit_refuses_the_next_create", async () => {
      const s = setup(true, 2);
      await s.service.create(input(), admin);
      expect((await create(s)).status).toBe(201);
      const r = await create(s);
      expect(r.status).toBe(409);
      expect(await json(r)).toEqual({
        error: "automation_limit",
        message:
          "You have reached the limit of 2 automations. Archive one to create another.",
      });
      expect((await create(s, cloudBody(), u2)).status).toBe(201);
      await s.service.create(input(), admin);
      expect(await rowCount()).toBe(4);
    });

    test("the_limit_counts_only_live_visible_rows", async () => {
      const s = setup(true, 2);
      await s.service.create(input(), admin);
      await s.service.create(input({ schedule: "*/30 9-17 * * 1-5" }), admin);
      const archived = await s.service.create(input(), admin);
      await s.service.archive(archived.id, admin);
      expect((await create(s)).status).toBe(201);
      expect((await create(s)).status).toBe(409);
    });

    test("two_creates_racing_at_the_limit", async () => {
      const s = setup(true, 1);
      const statuses = (
        await Promise.all([create(s), create(s, cloudBody({ name: "Other" }))])
      )
        .map((r) => r.status)
        .sort();
      expect(statuses).toEqual([201, 409]);
      expect(await rowCount()).toBe(1);
    });

    test("patch_edits_the_automation", async () => {
      const s = setup();
      const id = await createdId(s);
      const before = await json(await s.get(`/v1/automations/${id}`, u1));
      const r = await s.call("PATCH", `/v1/automations/${id}`, {
        instructions: "Summarise my calendar",
        schedule: {
          kind: "weekly",
          timezone: "Europe/Paris",
          daysOfWeek: [5, 1],
          hour: 7,
          minute: 30,
        },
      });
      expect(r.status).toBe(200);
      const body = await json(r);
      expect(accepts.automationDetail(body)).toBe(true);
      expect(body.revision.id).not.toBe(before.revision.id);
      expect(body.revision.version).toBe(1);
      expect(body.revision.instructions).toBe("Summarise my calendar");
      const row = await s.row(id);
      expect(row).toMatchObject({ cron: "30 7 * * 1,5", tz: "Europe/Paris" });
      const cj = s.cluster.cronJobs.get(objectName(row));
      expect(cj?.spec).toMatchObject({
        schedule: "30 7 * * 1,5",
        timeZone: "Europe/Paris",
      });
    });

    test("patch_with_the_editors_real_body_keeps_the_model", async () => {
      const s = setup();
      const id = await createdId(s);
      const before = await s.row(id);
      const d = await json(await s.get(`/v1/automations/${id}`, u1));
      // As automations-page.tsx inputFromDetail builds it, with a new name.
      const sent = {
        name: "Evening brief",
        instructions: d.revision.instructions,
        schedule: d.revision.schedule,
        model: d.revision.model,
      };
      expect(updateAutomationSchema.safeParse(sent).success).toBe(true);
      const r = await s.call("PATCH", `/v1/automations/${id}`, sent);
      expect(r.status).toBe(200);
      const body = await json(r);
      expect(body.automation.name).toBe("Evening brief");
      expect(body.revision.id).toBe(d.revision.id);
      const after = await s.row(id);
      expect(after.model).toBe(before.model);
      expect(after.name).toBe(before.name);
    });

    test("patch_keeps_an_admin_cron_the_editor_sends_back_unchanged", async () => {
      const s = setup();
      const a = await s.service.create(
        input({ schedule: "0 9 * * 1-5" }),
        admin,
      );
      const d = await json(await s.get(`/v1/automations/${a.id}`, u1));
      const ops = s.cluster.ops.length;
      const r = await s.call("PATCH", `/v1/automations/${a.id}`, {
        name: "Weekday brief",
        instructions: d.revision.instructions,
        schedule: d.revision.schedule,
        model: d.revision.model,
      });
      expect(r.status).toBe(200);
      expect((await json(r)).revision.id).toBe(d.revision.id);
      expect((await s.row(a.id)).cron).toBe("0 9 * * 1-5");
      expect(s.cluster.ops.slice(ops)).toEqual([]);
    });

    test("patch_refuses_a_runtime_under_sixty_seconds", async () => {
      const s = setup();
      const id = await createdId(s);
      const r = await s.call("PATCH", `/v1/automations/${id}`, {
        maximumRuntimeMs: 10_000,
      });
      expect(r.status).toBe(400);
      expect(await json(r)).toEqual({
        error: "invalid_request",
        message: "The runtime limit must be at least 60 seconds.",
      });
      const ok = await s.call("PATCH", `/v1/automations/${id}`, {
        maximumRuntimeMs: 120_000,
      });
      expect(ok.status).toBe(200);
      expect((await s.row(id)).active_deadline_seconds).toBe(120);
    });

    test("patch_refuses_a_runtime_over_two_hours_blank_instructions_and_an_empty_body", async () => {
      const s = setup();
      const id = await createdId(s);
      const before = await s.row(id);
      for (const [body, message] of [
        [
          { maximumRuntimeMs: 7_200_001 },
          "The runtime limit can be at most 120 minutes.",
        ],
        [{ instructions: "   " }, "Instructions can't be empty."],
        [{}, "The input is not valid"],
      ] as const) {
        const r = await s.call("PATCH", `/v1/automations/${id}`, body);
        expect(r.status).toBe(400);
        const b = await json(r);
        expect(b.error).toBe("invalid_request");
        expect(b.message).toContain(message);
      }
      expect(await s.row(id)).toEqual(before);
    });

    test("patch_refuses_a_move_to_the_desktop", async () => {
      const s = setup();
      const id = await createdId(s);
      for (const body of [
        { executionTarget: "desktop" },
        { workspaceId: "ws-1" },
      ]) {
        const r = await s.call("PATCH", `/v1/automations/${id}`, body);
        expect(r.status).toBe(400);
        expect(await json(r)).toEqual({
          error: "invalid_request",
          message: "Desktop automations aren't available on this server.",
        });
      }
      // The failure notifier's repair call is accepted.
      expect(
        (
          await s.call("PATCH", `/v1/automations/${id}`, {
            executionTarget: "cloud",
            workspaceId: null,
          })
        ).status,
      ).toBe(200);
    });

    test("deactivate_then_activate", async () => {
      const s = setup();
      const id = await createdId(s);
      const name = objectName(await s.row(id));
      const before = await json(await s.get(`/v1/automations/${id}`, u1));
      const off = await json(
        await s.call("POST", `/v1/automations/${id}/deactivate`, {}),
      );
      expect(accepts.automationDetail(off)).toBe(true);
      expect(off.automation.state).toBe("inactive");
      expect(s.cluster.cronJobs.get(name)?.spec?.suspend).toBe(true);
      const on = await json(
        await s.call("POST", `/v1/automations/${id}/activate`, {}),
      );
      expect(on.automation.state).toBe("active");
      expect(s.cluster.cronJobs.get(name)?.spec?.suspend).toBe(false);
      expect(on.revision.id).toBe(before.revision.id);
      expect(off.revision.id).toBe(before.revision.id);
    });

    test("archive_then_restore", async () => {
      const s = setup();
      const id = await createdId(s);
      const row = await s.row(id);
      const name = objectName(row);
      const job = s.cluster.runScheduled(name);
      const del = await s.call("DELETE", `/v1/automations/${id}`);
      expect(del.status).toBe(200);
      const body = await json(del);
      expect(accepts.automationDetail(body)).toBe(true);
      expect(body.automation.state).toBe("archived");
      expect(typeof body.automation.archivedAt).toBe("number");
      expect(s.cluster.cronJobs.get(name)?.spec?.suspend).toBe(true);
      expect(s.cluster.secrets.has(name)).toBe(true);
      expect(s.cluster.jobs.has(job.metadata?.name ?? "")).toBe(true);
      expect(await lastAudit(db)).toMatchObject({
        action: "automation.archive",
        actorSub: U1,
        targetId: id,
      });
      const list = await json(await s.get("/v1/automations", u1));
      expect(accepts.automationList(list)).toBe(true);
      expect(list.items[0].automation.state).toBe("archived");

      const audits = await auditCount(db);
      expect((await s.call("DELETE", `/v1/automations/${id}`)).status).toBe(
        200,
      );
      expect(await auditCount(db)).toBe(audits);

      for (const [method, path, sent] of [
        ["PATCH", `/v1/automations/${id}`, { name: "x" }],
        ["POST", `/v1/automations/${id}/activate`, {}],
      ] as const) {
        const r = await s.call(method, path, sent);
        expect(r.status).toBe(409);
        expect(await json(r)).toEqual({
          error: "automation_archived",
          message: "Restore this automation first.",
        });
      }
      const restored = await json(
        await s.call("POST", `/v1/automations/${id}/deactivate`, {}),
      );
      expect(restored.automation).toMatchObject({
        state: "inactive",
        archivedAt: null,
      });
      const on = await json(
        await s.call("POST", `/v1/automations/${id}/activate`, {}),
      );
      expect(on.automation.state).toBe("active");
    });

    test("another_users_id_is_404_on_every_write", async () => {
      const s = setup();
      const id = await createdId(s);
      const before = await s.row(id);
      const audits = await auditCount(db);
      for (const [method, path, sent] of [
        ["PATCH", `/v1/automations/${id}`, { name: "Mine now" }],
        ["POST", `/v1/automations/${id}/activate`, {}],
        ["POST", `/v1/automations/${id}/deactivate`, {}],
        ["DELETE", `/v1/automations/${id}`],
      ] as const) {
        const r = await s.call(method, path, sent, u2);
        expect([method, r.status]).toEqual([method, 404]);
        expect(await json(r)).toEqual({ error: "not_found" });
      }
      expect(await s.row(id)).toEqual(before);
      expect(await auditCount(db)).toBe(audits);
    });
  },
);
