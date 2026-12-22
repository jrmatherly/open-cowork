import { randomUUID } from "node:crypto";
import type { V1Job } from "@kubernetes/client-node";
import {
  accepts,
  createPersonalAgentRoutineSchema,
} from "@open-cowork/contract";
import { beforeAll, beforeEach, expect, test, vi } from "vitest";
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

    const turnRows = () =>
      db.kysely.selectFrom("app.agent_turns").selectAll().execute();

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

    test("run_now_by_a_collaborator_uses_their_own_thread", async () => {
      const s = await setup();
      const a = await s.agent();
      const path = `/v1/personal-agents/${a}`;
      await s.call("PATCH", path, { monthlyBudgetMicros: 5 });
      const id = await s.routine(a);
      await s.share(a, "collaborator");
      // The owner's budget pauses the schedule, never someone else's run.
      await db.kysely
        .updateTable("app.automations")
        .set({ status: "suspended_over_budget", model: "m2" })
        .where("id", "=", id)
        .execute();
      s.cluster.ops = [];
      const r = await s.call("POST", `${path}/run`, {}, u2);
      expect(r.status).toBe(202);
      const body = await json(r);
      expect(accepts.personalAgentRunResponse(body)).toBe(true);
      const [turn, ...more] = await turnRows();
      expect(more).toEqual([]);
      const at = clock.now();
      expect(body.run).toMatchObject({
        id: turn?.id,
        automationId: id,
        trigger: "manual",
        status: "running",
        modelId: "m1",
        attemptCount: 0,
        createdAt: at,
        updatedAt: at,
        startedAt: null,
        finishedAt: null,
      });
      expect(body.routine).toMatchObject({
        automation: {
          id,
          state: "needs_attention",
          needsAttentionReason: null,
        },
        latestRun: null,
      });
      const theirs = await json(
        await s.call("GET", "/v1/personal-agents", undefined, u2),
      );
      expect(body.agentRevision.id).toBe(theirs.items[0].revision.id);

      const share = await db.kysely
        .selectFrom("app.agent_shares")
        .select("id")
        .executeTakeFirstOrThrow();
      expect(turn).toMatchObject({ share_id: share.id, routine_id: id });
      await s.deps.agents?.turns.start(turn?.id ?? "");
      expect(s.cluster.ops).toEqual([
        `createClaim agt-${share.id}`,
        `applySecret agt-${share.id}`,
        `createJob turn-${turn?.id}`,
      ]);
      expect(
        Buffer.from(
          s.cluster.secrets.get(`agt-${share.id}`)?.data?.OCW_PROMPT ?? "",
          "base64",
        ).toString(),
      ).toBe("Summarise new bugs.");
      const token = await db.kysely
        .selectFrom("app.mcp_tokens as t")
        .innerJoin("app.agent_turns as r", "r.token_id", "t.id")
        .select("t.user_id")
        .execute();
      expect(token).toEqual([{ user_id: U2 }]);

      const chat = async (bearer: string) =>
        json(await s.call("GET", `${path}/standing-chat`, undefined, bearer));
      const mine = await chat(u2);
      expect(mine.turns.map((t: { message: string }) => t.message)).toEqual([
        'Run "Check bugs" now.',
      ]);
      expect(JSON.stringify(mine)).not.toContain("Summarise new bugs.");
      expect((await chat(u1)).turns).toEqual([]);
      for (const bearer of [u1, u2])
        expect(
          await json(await s.call("GET", `${path}/runs`, undefined, bearer)),
        ).toEqual({ items: [] });

      const busy = await s.call("POST", `${path}/run`, {}, u2);
      expect(busy.status).toBe(409);
      expect((await json(busy)).error).toBe("personal_agent_chat_busy");
    });

    test("a_collaborators_refused_run_leaves_no_turn", async () => {
      const s = await setup();
      const a = await s.agent();
      const b = await s.agent();
      const id = await s.routine(a);
      const other = await s.routine(b);
      await s.share(a, "collaborator");
      const run = async (routineId: string) => {
        const path = `/v1/personal-agents/${a}/run`;
        const r = await s.call("POST", path, { routineId }, u2);
        return [r.status, (await json(r)).error];
      };
      expect(await run(other)).toEqual([404, "not_found"]);
      const jobs = [];
      for (let i = 0; i < 3; i++)
        jobs.push(await scheduled(s, other, clock.now()));
      expect(await run(id)).toEqual([409, "personal_agent_run_queue_full"]);
      for (const j of jobs) succeed(j);
      await db.kysely.deleteFrom("app.org_config_versions").execute();
      expect(await run(id)).toEqual([409, "default_model_unset"]);
      await s.service.archive(id, { userId: U1 });
      expect(await run(id)).toEqual([404, "not_found"]);
      expect(await turnRows()).toEqual([]);
    });

    test("run_now_by_the_owner_is_unchanged", async () => {
      const s = await setup();
      const a = await s.agent();
      const id = await s.routine(a);
      await s.share(a, "collaborator");
      const r = await s.call("POST", `/v1/personal-agents/${a}/run`, {});
      expect(r.status).toBe(202);
      const { run, routine } = await json(r);
      const cronJob = objectName(await s.row(id));
      expect(
        s.cluster.jobs.get(run.id)?.metadata?.ownerReferences?.[0]?.name,
      ).toBe(cronJob);
      expect(routine.latestRun.id).toBe(run.id);
      expect(await turnRows()).toEqual([]);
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

    /** U1's shared agent with four runs: before the share, after it, by hand, and still going. */
    const fourRuns = async () => {
      const s = await setup();
      const a = await s.agent();
      const id = await s.routine(a);
      const start = clock.now();
      const before = await scheduled(s, id, start);
      succeed(before);
      clock.advance(1000);
      await s.share(a, "collaborator");
      const after = await scheduled(s, id, clock.now());
      succeed(after);
      const { run } = await json(
        await s.call("POST", `/v1/personal-agents/${a}/run`, {}),
      );
      const manual = s.cluster.jobs.get(run.id) as V1Job;
      // biome-ignore lint/style/noNonNullAssertion: the server names its Jobs.
      manual.metadata!.creationTimestamp = new Date(start + 2000);
      succeed(manual);
      const going = await scheduled(s, id, start + 3000);
      const names = [before, after, manual, going].map(
        (j) => j.metadata?.name ?? "",
      );
      for (const n of names) s.cluster.logs.set(n, `log of ${n}`);
      const runs = async (query = "") => {
        const path = `/v1/personal-agents/${a}/runs${query}`;
        const body = await json(await s.call("GET", path, undefined, u2));
        expect(accepts.personalAgentRunList(body)).toBe(true);
        return body.items.map((i: { id: string; resultSummary: unknown }) => [
          i.id,
          i.resultSummary,
        ]);
      };
      return { s, a, id, start, names, runs };
    };

    test("a_collaborator_reads_scheduled_results_from_their_first_day", async () => {
      const { s, a, id, start, names, runs } = await fourRuns();
      const [, after = "", , going] = names;
      expect(await runs()).toEqual([
        [going, null],
        [after, `log of ${after}`],
      ]);
      expect(await runs("?limit=1")).toEqual([[going, null]]);

      const failed = await scheduled(s, id, start + 4000);
      failed.status = { conditions: [{ type: "Failed", status: "True" }] };
      const name = failed.metadata?.name ?? "";
      s.cluster.logs.set(name, "stack trace");
      expect((await runs())[0]).toEqual([name, null]);
      const own = await json(
        await s.call("GET", `/v1/personal-agents/${a}/runs`),
      );
      expect(own.items).toHaveLength(5);
      for (const i of own.items) expect(i.resultSummary).toBeNull();
    });

    test("a_finished_log_is_read_once", async () => {
      const { s, names, runs } = await fourRuns();
      const [, after = ""] = names;
      const text = "x".repeat(20_001);
      s.cluster.logs.set(after, "");
      const read = vi.spyOn(s.cluster, "readLog");
      // Neither an empty read nor a failed one is kept.
      expect((await runs())[1]).toEqual([after, null]);
      read.mockRejectedValueOnce(new Error("gone"));
      expect((await runs())[1]).toEqual([after, null]);
      s.cluster.logs.set(after, text);
      read.mockClear();
      for (let i = 0; i < 2; i++)
        expect((await runs())[1]).toEqual([after, text.slice(1)]);
      expect(read.mock.calls.map(([n]) => n)).toEqual([after]);
    });

    test("a_cached_result_is_gone_after_a_new_share", async () => {
      const { s, a, names, runs } = await fourRuns();
      const [, after = ""] = names;
      expect(await runs()).toContainEqual([after, `log of ${after}`]);
      const path = `/v1/personal-agents/${a}/shares/${U2}`;
      expect((await s.call("DELETE", path)).status).toBe(200);
      clock.advance(10_000);
      await s.share(a, "collaborator");
      expect(await runs()).toEqual([]);
    });

    test("a_run_cannot_be_opened_by_id", async () => {
      const { s, a, names } = await fourRuns();
      for (const n of names) {
        const path = `/v1/personal-agents/${a}/runs/${n}`;
        const r = await s.call("GET", path, undefined, u2);
        expect([n, r.status]).toEqual([n, 404]);
        expect(await r.text()).toBe('{"error":"not_found"}');
        expect((await s.call("GET", path)).status).toBe(200);
      }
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
