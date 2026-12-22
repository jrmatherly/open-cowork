import { randomUUID } from "node:crypto";
import type { V1Job } from "@kubernetes/client-node";
import {
  accepts,
  createPersonalAgentRoutineSchema,
} from "@open-cowork/contract";
import { beforeAll, beforeEach, expect, test } from "vitest";
import { objectName } from "../automations/render.js";
import type { AutomationInput } from "../automations/schema.js";
import { createApp } from "../http/app.js";
import { publishModel, testAgents } from "../testing/agents.js";
import {
  auditCount,
  createDesktopSessionRow,
  PUBLIC,
  seedUser,
  U1,
  U2,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

const INTERVAL = {
  kind: "interval",
  timezone: "UTC",
  everyHours: 1,
  daysOfWeek: [1, 2, 3, 4, 5],
  startHour: 9,
  endHour: 18,
};
const DAILY_9 = { kind: "daily", timezone: "UTC", hour: 9, minute: 0 };
const routineBody = (over: Record<string, unknown> = {}) => ({
  name: "Check bugs",
  instructions: "Summarise new bugs.",
  schedule: INTERVAL,
  ...over,
});
const plain = (ownerUserId: string): AutomationInput => ({
  name: `p-${randomUUID().slice(0, 8)}`,
  schedule: "0 9 * * *",
  timeZone: "UTC",
  prompt: "Summarise my inbox",
  model: "m1",
  enabled: true,
  activeDeadlineSeconds: 900,
  ownerUserId,
});

forEachServerEngine(
  "personal agent routine routes",
  ({ db, config, clock }) => {
    let u1: string;
    let u2: string;
    beforeAll(async () => {
      await seedUser(db, U1);
      await seedUser(db, U2);
      u1 = await createDesktopSessionRow(db, U1);
      u2 = await createDesktopSessionRow(db, U2);
    });
    beforeEach(async () => {
      await db.kysely.deleteFrom("app.org_config_versions").execute();
      await db.kysely.deleteFrom("app.automations").execute();
      await db.kysely.deleteFrom("app.personal_agents").execute();
    });

    async function setup(o: { model?: boolean; limitPerUser?: number } = {}) {
      const { deps, cluster } = testAgents({
        db,
        config,
        now: clock.now,
        limitPerUser: o.limitPerUser,
      });
      if (o.model !== false) await publishModel(deps, "ocw-llms/m1");
      const app = createApp(deps);
      const call = (
        method: string,
        path: string,
        body?: unknown,
        bearer = u1,
      ) => request(app, method, path, { host: PUBLIC, bearer, body });
      const agent = async (bearer = u1) =>
        (
          await json(
            await call(
              "POST",
              "/v1/personal-agents",
              { name: "Agent", brief: "B" },
              bearer,
            ),
          )
        ).agent.id as string;
      const routine = async (agentId: string, over = {}, bearer = u1) => {
        const r = await call(
          "POST",
          `/v1/personal-agents/${agentId}/routines`,
          routineBody(over),
          bearer,
        );
        expect(r.status).toBe(201);
        return (await json(r)).automation.id as string;
      };
      /** Shares U1's agent with U2. */
      const share = async (agentId: string, role: string) => {
        const path = `/v1/personal-agents/${agentId}/shares/${U2}`;
        expect((await call("PUT", path, { role })).status).toBe(200);
      };
      const row = (id: string) =>
        db.kysely
          .selectFrom("app.automations")
          .selectAll()
          .where("id", "=", id)
          .executeTakeFirstOrThrow();
      const rowCount = async () =>
        (await db.kysely.selectFrom("app.automations").select("id").execute())
          .length;
      // biome-ignore lint/style/noNonNullAssertion: testAgents sets it.
      const service = deps.automations!.service;
      return {
        deps,
        cluster,
        call,
        agent,
        routine,
        share,
        row,
        rowCount,
        service,
      };
    }
    type S = Awaited<ReturnType<typeof setup>>;

    const scheduled = async (s: S, id: string, at: number): Promise<V1Job> => {
      const job = s.cluster.runScheduled(objectName(await s.row(id)));
      // biome-ignore lint/style/noNonNullAssertion: runScheduled sets metadata.
      job.metadata!.creationTimestamp = new Date(at);
      return job;
    };
    const succeed = (job: V1Job) => {
      const at = new Date(clock.now());
      job.status = {
        startTime: at,
        completionTime: at,
        conditions: [
          { type: "Complete", status: "True", lastTransitionTime: at },
        ],
      };
    };

    test("create_a_routine_from_the_proposal_cards_body", async () => {
      const s = await setup();
      const a = await s.agent();
      const sent = routineBody();
      expect(createPersonalAgentRoutineSchema.safeParse(sent).success).toBe(
        true,
      );
      const r = await s.call("POST", `/v1/personal-agents/${a}/routines`, sent);
      expect(r.status).toBe(201);
      const body = await json(r);
      expect(accepts.automationDetail(body)).toBe(true);
      expect("request" in body).toBe(false);
      expect(body.automation.name).toBe("Check bugs");
      expect(body.automation.agentId).toBe(a);
      const row = await s.row(body.automation.id);
      expect(row).toMatchObject({
        agent_id: a,
        model: "m1",
        user_id: U1,
        created_by: U1,
        title: "Check bugs",
      });
      expect(s.cluster.cronJobs.has(objectName(row))).toBe(true);
      const detail = await json(await s.call("GET", "/v1/personal-agents"));
      const d = detail.items[0];
      expect(accepts.personalAgentDetail(d)).toBe(true);
      expect(d.routineCount).toBe(1);
      expect(d.routines).toHaveLength(1);
      expect(d.routines[0]).toMatchObject({
        id: body.automation.id,
        state: "active",
        schedule: INTERVAL,
      });
    });

    test("create_with_a_picked_model_stores_it", async () => {
      const s = await setup({ model: false });
      const a = await s.agent();
      const id = await s.routine(a, {
        model: { providerId: "lpr_ocw_llms", modelId: "m1" },
      });
      expect((await s.row(id)).model).toBe("m1");
    });

    test("create_with_no_default_model_is_409_default_model_unset", async () => {
      const s = await setup({ model: false });
      const a = await s.agent();
      const r = await s.call(
        "POST",
        `/v1/personal-agents/${a}/routines`,
        routineBody(),
      );
      expect(r.status).toBe(409);
      expect(await json(r)).toEqual({
        error: "default_model_unset",
        message: "Ask an administrator to set the default model in Org config.",
      });
      expect(await s.rowCount()).toBe(0);
    });

    test("create_refuses_what_c1_refuses", async () => {
      const s = await setup();
      const a = await s.agent();
      for (const [over, message] of [
        [
          {
            schedule: {
              kind: "once",
              runAt: "2027-01-01T09:00:00Z",
              timezone: "UTC",
            },
          },
          undefined,
        ],
        [
          { instructions: "x".repeat(16_001) },
          "Instructions can be at most 16,000 characters.",
        ],
        [{ instructions: "   " }, "Instructions can't be empty."],
        [{ extra: 1 }, undefined],
      ] as const) {
        const r = await s.call(
          "POST",
          `/v1/personal-agents/${a}/routines`,
          routineBody(over),
        );
        expect(r.status).toBe(400);
        const body = await json(r);
        expect(body.error).toBe("invalid_request");
        expect(typeof body.message).toBe("string");
        if (message !== undefined) expect(body.message).toBe(message);
      }
      expect(await s.rowCount()).toBe(0);
    });

    test("routines_count_toward_the_automation_limit", async () => {
      const s = await setup({ limitPerUser: 1 });
      await s.service.create(plain(U1), { userId: U1 });
      const a = await s.agent();
      const r = await s.call(
        "POST",
        `/v1/personal-agents/${a}/routines`,
        routineBody(),
      );
      expect(r.status).toBe(409);
      expect((await json(r)).error).toBe("automation_limit");
    });

    test("patch_pauses_and_resumes", async () => {
      const s = await setup();
      const a = await s.agent();
      const id = await s.routine(a);
      const path = `/v1/personal-agents/${a}/routines/${id}`;
      const off = await s.call("PATCH", path, { active: false });
      expect(off.status).toBe(200);
      const offBody = await json(off);
      expect(accepts.automationDetail(offBody)).toBe(true);
      expect("request" in offBody).toBe(false);
      expect(offBody.automation.state).toBe("inactive");
      expect(
        s.cluster.cronJobs.get(objectName(await s.row(id)))?.spec?.suspend,
      ).toBe(true);
      const on = await json(await s.call("PATCH", path, { active: true }));
      expect(on.automation.state).toBe("active");
      expect("request" in on).toBe(false);
    });

    test("patch_edits_name_instructions_and_schedule", async () => {
      const s = await setup();
      const a = await s.agent();
      const id = await s.routine(a);
      const path = `/v1/personal-agents/${a}/routines/${id}`;
      const r = await s.call("PATCH", path, {
        name: "Renamed",
        instructions: "Do it.",
        schedule: DAILY_9,
      });
      expect(r.status).toBe(200);
      const body = await json(r);
      expect(accepts.automationDetail(body)).toBe(true);
      expect("request" in body).toBe(false);
      expect(body.automation.name).toBe("Renamed");
      expect(await s.row(id)).toMatchObject({
        title: "Renamed",
        prompt: "Do it.",
        cron: "0 9 * * *",
      });
      expect((await s.call("PATCH", path, {})).status).toBe(400);
      const long = await s.call("PATCH", path, {
        instructions: "x".repeat(16_001),
      });
      expect(long.status).toBe(400);
      expect((await json(long)).message).toBe(
        "Instructions can be at most 16,000 characters.",
      );
    });

    test("a_manager_is_not_told_why_the_owners_routine_needs_attention", async () => {
      const s = await setup();
      const a = await s.agent();
      const id = await s.routine(a);
      await s.share(a, "manager");
      const unchanged = async (bearer: string) => {
        const r = await s.call(
          "PATCH",
          `/v1/personal-agents/${a}/routines/${id}`,
          { name: "Check bugs" },
          bearer,
        );
        expect(r.status).toBe(200);
        const body = await json(r);
        expect(accepts.automationDetail(body)).toBe(true);
        return body.automation;
      };
      for (const status of [
        "suspended_over_budget",
        "suspended_no_key",
      ] as const) {
        await db.kysely
          .updateTable("app.automations")
          .set({ status })
          .where("id", "=", id)
          .execute();
        expect(await unchanged(u2)).toMatchObject({
          state: "needs_attention",
          needsAttentionReason: null,
        });
      }
      expect((await unchanged(u1)).needsAttentionReason).not.toBeNull();
    });

    test("run_now_answers_run_routine_and_revision", async () => {
      const s = await setup();
      const a = await s.agent();
      const id = await s.routine(a);
      const r = await s.call("POST", `/v1/personal-agents/${a}/run`, {
        routineId: id,
      });
      expect(r.status).toBe(202);
      const body = await json(r);
      expect(accepts.personalAgentRunResponse(body)).toBe(true);
      expect(body.run.trigger).toBe("manual");
      expect(typeof body.run.id).toBe("string");
      expect(body.routine.automation.id).toBe(id);
      expect(body.agentRevision.version).toBe(1);
      const detail = (await json(await s.call("GET", "/v1/personal-agents")))
        .items[0];
      expect(body.agentRevision.id).toBe(detail.revision.id);

      // One routine: no routineId needed. No body at all is fine too.
      succeed(s.cluster.jobs.get(body.run.id) as V1Job);
      const only = await s.call("POST", `/v1/personal-agents/${a}/run`);
      expect(only.status).toBe(202);
      expect((await json(only)).routine.automation.id).toBe(id);

      await s.routine(a, { name: "Second" });
      const two = await s.call("POST", `/v1/personal-agents/${a}/run`, {});
      expect(two.status).toBe(400);
      expect((await json(two)).message).toBe("Say which routine to run.");

      const empty = await s.agent();
      const none = await s.call("POST", `/v1/personal-agents/${empty}/run`, {});
      expect(none.status).toBe(400);
      expect((await json(none)).message).toBe(
        "This agent has no routine to run.",
      );
    });

    test("run_now_with_the_slots_full_is_409_run_queue_full", async () => {
      const s = await setup();
      const a = await s.agent();
      const id = await s.routine(a);
      const mine = await s.service.create(plain(U1), { userId: U1 });
      const theirs = await s.service.create(plain(U2), { userId: U2 });
      await scheduled(s, mine.id, clock.now());
      const last = await scheduled(s, theirs.id, clock.now());
      s.cluster.jobs.set("turn-other", {
        metadata: {
          name: "turn-other",
          labels: {
            "app.kubernetes.io/managed-by": "open-cowork",
            "open-cowork.dev/agent-id": randomUUID(),
            "open-cowork.dev/turn-id": randomUUID(),
          },
        },
      });
      const before = s.cluster.jobs.size;
      const r = await s.call("POST", `/v1/personal-agents/${a}/run`, {
        routineId: id,
      });
      expect(r.status).toBe(409);
      const body = await json(r);
      expect(body.error).toBe("personal_agent_run_queue_full");
      expect(typeof body.message).toBe("string");
      expect(s.cluster.jobs.size).toBe(before);

      succeed(last);
      expect(
        (
          await s.call("POST", `/v1/personal-agents/${a}/run`, {
            routineId: id,
          })
        ).status,
      ).toBe(202);
    });

    test("runs_lists_the_agents_runs_newest_first", async () => {
      const s = await setup();
      const a = await s.agent();
      const first = await s.routine(a);
      const second = await s.routine(a, { name: "Second" });
      const other = await s.service.create(plain(U1), { userId: U1 });
      const old = await scheduled(s, first, 1_000);
      const recent = await scheduled(s, second, 2_000);
      await scheduled(s, other.id, 3_000);
      const reads = s.cluster.reads;
      const r = await s.call("GET", `/v1/personal-agents/${a}/runs?limit=10`);
      expect(r.status).toBe(200);
      expect(s.cluster.reads - reads).toBe(1);
      const body = await json(r);
      expect(accepts.personalAgentRunList(body)).toBe(true);
      expect(body.items.map((i: { id: string }) => i.id)).toEqual([
        recent.metadata?.name,
        old.metadata?.name,
      ]);
      const one = await json(
        await s.call("GET", `/v1/personal-agents/${a}/runs?limit=1`),
      );
      expect(one.items).toHaveLength(1);
      expect(
        (await s.call("GET", `/v1/personal-agents/${a}/runs?limit=0`)).status,
      ).toBe(400);
    });

    test("the_receipt_is_c1s", async () => {
      const s = await setup();
      const a = await s.agent();
      const id = await s.routine(a);
      const job = await scheduled(s, id, clock.now());
      succeed(job);
      const name = job.metadata?.name ?? "";
      s.cluster.logs.set(name, "done: 3 bugs");
      const r = await s.call("GET", `/v1/personal-agents/${a}/runs/${name}`);
      expect(r.status).toBe(200);
      const body = await json(r);
      expect(accepts.automationRunReceipt(body)).toBe(true);
      expect(body.events).toEqual([]);
      expect(body.run.resultSummary).toBe("done: 3 bugs");
      expect(body.automation.id).toBe(id);
    });

    test("a_routine_of_another_agent_is_404", async () => {
      const s = await setup();
      const a = await s.agent();
      const b = await s.agent();
      const ra = await s.routine(a);
      const rb = await s.routine(b);
      const p = await s.service.create(plain(U1), { userId: U1 });
      const pJob = await scheduled(s, p.id, clock.now());
      const raJob = await scheduled(s, ra, clock.now());
      const audits = await auditCount(db);
      const before = await db.kysely
        .selectFrom("app.automations")
        .selectAll()
        .orderBy("id")
        .execute();
      const jobs = s.cluster.jobs.size;
      const notFound = async (
        method: string,
        path: string,
        body?: unknown,
        bearer = u1,
      ) => {
        const r = await s.call(method, path, body, bearer);
        expect([method, path, r.status]).toEqual([method, path, 404]);
        expect(await r.text()).toBe('{"error":"not_found"}');
      };
      for (const rid of [rb, p.id, randomUUID(), "x"]) {
        await notFound("PATCH", `/v1/personal-agents/${a}/routines/${rid}`, {
          active: false,
        });
        await notFound("POST", `/v1/personal-agents/${a}/run`, {
          routineId: rid,
        });
      }
      await notFound(
        "GET",
        `/v1/personal-agents/${a}/runs/${pJob.metadata?.name}`,
      );
      await notFound(
        "GET",
        `/v1/personal-agents/${b}/runs/${raJob.metadata?.name}`,
      );
      for (const [method, path, body] of [
        ["POST", `/v1/personal-agents/${a}/routines`, routineBody()],
        ["PATCH", `/v1/personal-agents/${a}/routines/${ra}`, { active: false }],
        ["POST", `/v1/personal-agents/${a}/run`, { routineId: ra }],
        ["GET", `/v1/personal-agents/${a}/runs`],
        ["GET", `/v1/personal-agents/${a}/runs/${raJob.metadata?.name}`],
      ] as const)
        await notFound(method, path, body, u2);
      expect(
        await db.kysely
          .selectFrom("app.automations")
          .selectAll()
          .orderBy("id")
          .execute(),
      ).toEqual(before);
      expect(await auditCount(db)).toBe(audits);
      expect(s.cluster.jobs.size).toBe(jobs);
    });

    test("an_archived_agent_refuses_routine_writes", async () => {
      const s = await setup();
      const a = await s.agent();
      const id = await s.routine(a);
      const job = await scheduled(s, id, clock.now());
      expect((await s.call("DELETE", `/v1/personal-agents/${a}`)).status).toBe(
        200,
      );
      for (const [method, path, body] of [
        ["POST", `/v1/personal-agents/${a}/routines`, routineBody()],
        ["PATCH", `/v1/personal-agents/${a}/routines/${id}`, { active: true }],
        ["POST", `/v1/personal-agents/${a}/run`, { routineId: id }],
      ] as const) {
        const r = await s.call(method, path, body);
        expect([method, r.status]).toEqual([method, 409]);
        expect((await json(r)).error).toBe("personal_agent_archived");
      }
      const runs = await json(
        await s.call("GET", `/v1/personal-agents/${a}/runs`),
      );
      expect(runs.items.map((i: { id: string }) => i.id)).toEqual([
        job.metadata?.name,
      ]);
    });
  },
);
