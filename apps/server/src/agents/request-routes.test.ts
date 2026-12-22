import { randomUUID } from "node:crypto";
import { accepts } from "@open-cowork/contract";
import { beforeAll, beforeEach, expect, test } from "vitest";
import type { AutomationInput } from "../automations/schema.js";
import { createApp } from "../http/app.js";
import {
  ACCEPTED_SCHEDULES,
  publishModel,
  testAgents,
} from "../testing/agents.js";
import {
  auditCount,
  createDesktopSessionRow,
  PUBLIC,
  seedUser,
  U1,
  U2,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { accessTo } from "./shares.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

const MORNING = {
  name: "Morning digest",
  instructions: "Summarise my inbox.",
  schedule: { kind: "daily", hour: 9, minute: 0, timezone: "America/Chicago" },
};
const toolLine = (callId: string, tool: string, input: unknown) =>
  JSON.stringify({
    type: "tool_use",
    part: {
      id: callId,
      tool,
      state: { status: "completed", input, output: "Sent." },
    },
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
  "personal agent request routes",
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

    async function setup(o: { limitPerUser?: number } = {}) {
      const { deps, cluster } = testAgents({
        db,
        config,
        now: clock.now,
        limitPerUser: o.limitPerUser,
      });
      await publishModel(deps, "ocw-llms/m1");
      // biome-ignore lint/style/noNonNullAssertion: testAgents sets both.
      const agents = deps.agents!;
      // biome-ignore lint/style/noNonNullAssertion: testAgents sets it.
      const service = deps.automations!.service;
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
              { name: "Agent", brief: "Sort my inbox." },
              bearer,
            ),
          )
        ).agent.id as string;
      /** One finished turn whose output holds `lines`, read by one pass; returns the agent's requests. */
      const turn = async (agentId: string, lines: string[]) => {
        const { agent: a } = await accessTo(deps, agentId, U1);
        const { turn: t, started } = await agents.turns.send(a, {
          clientMessageId: randomUUID(),
          message: "make a routine",
        });
        await started;
        const name = `turn-${t.id}`;
        cluster.logs.set(name, lines.join("\n"));
        const job = cluster.jobs.get(name);
        if (job === undefined) throw new Error("no Job");
        job.status = { conditions: [{ type: "Complete", status: "True" }] };
        await agents.turns.pass();
        cluster.reap(name);
        return requests(agentId);
      };
      const requests = async (agentId: string, bearer = u1) => {
        const r = await call(
          "GET",
          `/v1/personal-agents/${agentId}/requests`,
          undefined,
          bearer,
        );
        expect(r.status).toBe(200);
        const body = await json(r);
        expect(accepts.personalAgentRequestList(body)).toBe(true);
        return body.items as {
          id: string;
          status: string;
          decidedAt: string | null;
          createdAt: string;
          change: Record<string, unknown>;
        }[];
      };
      const propose = async (agentId: string, input: unknown = MORNING) => {
        const items = await turn(agentId, [
          toolLine("call_1", "agent_propose_routine", input),
        ]);
        // biome-ignore lint/style/noNonNullAssertion: the newest is last.
        return items.at(-1)!.id;
      };
      const decide = (
        agentId: string,
        rid: string,
        decision: string,
        bearer = u1,
      ) =>
        call(
          "POST",
          `/v1/personal-agents/${agentId}/requests/${rid}/decision`,
          { decision },
          bearer,
        );
      const routines = async () =>
        db.kysely.selectFrom("app.automations").selectAll().execute();
      const detail = async (agentId: string) =>
        (await json(await call("GET", "/v1/personal-agents"))).items.find(
          (d: { agent: { id: string } }) => d.agent.id === agentId,
        );
      return {
        deps,
        cluster,
        service,
        call,
        agent,
        turn,
        requests,
        propose,
        decide,
        routines,
        detail,
      };
    }

    test("the_list_is_empty_then_shows_a_filed_request", async () => {
      const s = await setup();
      const id = await s.agent();
      expect(await s.requests(id)).toEqual([]);
      const items = await s.turn(id, [
        toolLine("call_1", "agent_propose_routine", MORNING),
      ]);
      expect(items).toHaveLength(1);
      expect(items[0]?.status).toBe("pending");
      expect(
        (items[0]?.change.newRoutine as { name: string } | undefined)?.name,
      ).toBe("Morning digest");
      const d = await s.detail(id);
      expect(d.openRequestCount).toBe(1);
      const reads = s.cluster.reads;
      await s.requests(id);
      await s.requests(id);
      expect(s.cluster.reads).toBe(reads);
    });

    const turnRow = async (agentId: string) =>
      db.kysely
        .selectFrom("app.agent_turns")
        .select(["status", "reply", "error"])
        .where("agent_id", "=", agentId)
        .executeTakeFirstOrThrow();

    test("a_proposal_postgres_cannot_store_ends_the_turn_and_files_nothing", async () => {
      const s = await setup();
      const id = await s.agent();
      const items = await s.turn(id, [
        toolLine("call_1", "agent_propose_routine", {
          ...MORNING,
          instructions: "a\u0000b",
        }),
      ]);
      expect(items).toEqual([]);
      expect(await turnRow(id)).toMatchObject({ status: "succeeded" });
    });

    test("a_reply_postgres_cannot_store_as_is_is_stored_and_readable", async () => {
      const s = await setup();
      const id = await s.agent();
      await s.turn(id, [
        JSON.stringify({ type: "text", part: { text: "a\u0000b\ud800c" } }),
      ]);
      expect(await turnRow(id)).toMatchObject({
        status: "succeeded",
        reply: "ab�c",
      });
    });

    test("approve_creates_the_routine_as_the_owner", async () => {
      const s = await setup();
      const id = await s.agent();
      const rid = await s.propose(id);
      const r = await s.decide(id, rid, "approve");
      expect(r.status).toBe(200);
      const body = await json(r);
      expect(accepts.personalAgentRequest(body)).toBe(true);
      expect(body.status).toBe("approved");
      expect(body.canDecide).toEqual([]);
      const rows = await s.routines();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        agent_id: id,
        title: "Morning digest",
        cron: "0 9 * * *",
        tz: "America/Chicago",
        model: "m1",
        created_by: U1,
      });
      const audits = await db.kysely
        .selectFrom("app.audit_log")
        .select(["action", "actor_sub"])
        .where("action", "in", [
          "automation.create",
          "personal_agent.request_decide",
        ])
        .execute();
      expect(audits.map((a) => a.action).sort()).toEqual([
        "automation.create",
        "personal_agent.request_decide",
      ]);
      expect(audits.every((a) => a.actor_sub === U1)).toBe(true);
      expect((await s.detail(id)).openRequestCount).toBe(0);
    });

    test("approve_twice_creates_one_routine", async () => {
      const s = await setup();
      const id = await s.agent();
      const rid = await s.propose(id);
      const rs = await Promise.all([
        s.decide(id, rid, "approve"),
        s.decide(id, rid, "approve"),
      ]);
      expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
      const stale = rs.find((r) => r.status === 409) as Response;
      expect((await json(stale)).error).toBe("personal_agent_change_stale");
      expect(await s.routines()).toHaveLength(1);
    });

    test("deny_changes_nothing", async () => {
      const s = await setup();
      const id = await s.agent();
      const rid = await s.propose(id);
      const r = await s.decide(id, rid, "deny");
      expect(r.status).toBe(200);
      const body = await json(r);
      expect(accepts.personalAgentRequest(body)).toBe(true);
      expect(body.status).toBe("denied");
      expect(await s.routines()).toHaveLength(0);
      const again = await s.decide(id, rid, "approve");
      expect(again.status).toBe(409);
      expect(await json(again)).toMatchObject({
        error: "personal_agent_change_stale",
        message: "This request was already answered.",
      });
    });

    const routineId = async (
      s: Awaited<ReturnType<typeof setup>>,
      id: string,
    ) => {
      const rid = await s.propose(id);
      expect((await s.decide(id, rid, "approve")).status).toBe(200);
      // biome-ignore lint/style/noNonNullAssertion: one routine.
      return (await s.routines())[0]!.id;
    };

    test("approve_a_pause", async () => {
      const s = await setup();
      const id = await s.agent();
      const routine = await routineId(s, id);
      const items = await s.turn(id, [
        toolLine("call_2", "agent_pause_routine", { routineId: routine }),
      ]);
      // biome-ignore lint/style/noNonNullAssertion: the routine's request is decided.
      const pause = items.find((r) => r.status === "pending")!;
      expect(pause.change).toEqual({ routineId: routine, active: false });
      expect((await s.decide(id, pause.id, "approve")).status).toBe(200);
      const d = await s.detail(id);
      expect(d.routines[0].state).toBe("inactive");
      // biome-ignore lint/style/noNonNullAssertion: one routine.
      const row = (await s.routines())[0]!;
      expect(row.enabled).toBe(false);
    });

    test("approve_a_pause_of_an_archived_routine_is_stale_and_stays_pending", async () => {
      const s = await setup();
      const id = await s.agent();
      const routine = await routineId(s, id);
      const items = await s.turn(id, [
        toolLine("call_2", "agent_pause_routine", { routineId: routine }),
      ]);
      // biome-ignore lint/style/noNonNullAssertion: the routine's request is decided.
      const pause = items.find((r) => r.status === "pending")!;
      await s.service.archive(routine, { userId: U1 });
      const r = await s.decide(id, pause.id, "approve");
      expect(r.status).toBe(409);
      expect((await json(r)).error).toBe("personal_agent_change_stale");
      const after = (await s.requests(id)).find((x) => x.id === pause.id);
      expect(after).toMatchObject({ status: "pending", decidedAt: null });
    });

    test("approve_a_new_brief", async () => {
      const s = await setup();
      const id = await s.agent();
      const before = await s.detail(id);
      const items = await s.turn(id, [
        toolLine("call_1", "agent_set_brief", { brief: "Triage bugs." }),
      ]);
      // biome-ignore lint/style/noNonNullAssertion: one request.
      expect((await s.decide(id, items[0]!.id, "approve")).status).toBe(200);
      const after = await s.detail(id);
      expect(after.revision.brief).toBe("Triage bugs.");
      expect(after.revision.id).not.toBe(before.revision.id);
    });

    test("a_failed_apply_leaves_the_request_pending", async () => {
      const s = await setup({ limitPerUser: 1 });
      const id = await s.agent();
      const other = await s.service.create(plain(U1), { userId: U1 });
      const rid = await s.propose(id);
      const r = await s.decide(id, rid, "approve");
      expect(r.status).toBe(409);
      const body = await json(r);
      expect(body.error).toBe("automation_limit");
      expect(typeof body.message).toBe("string");
      expect((await s.requests(id))[0]).toMatchObject({
        status: "pending",
        decidedAt: null,
      });
      await s.service.archive(other.id, { userId: U1 });
      expect((await s.decide(id, rid, "approve")).status).toBe(200);
    });

    test("only_approve_and_deny_are_taken", async () => {
      const s = await setup();
      const id = await s.agent();
      const rid = await s.propose(id);
      for (const decision of ["allow_once", "always_allow", "turn_on"]) {
        const r = await s.decide(id, rid, decision);
        expect(r.status).toBe(400);
        expect(await json(r)).toEqual({
          error: "invalid_request",
          message: "Only approve and deny apply to a change request.",
        });
      }
      expect((await s.decide(id, rid, "maybe")).status).toBe(400);
      expect((await s.requests(id))[0]?.status).toBe("pending");
    });

    test("a_request_of_another_agent_is_404", async () => {
      const s = await setup();
      const first = await s.agent();
      const second = await s.agent();
      const theirs = await s.propose(second);
      const mine = await s.propose(first);
      const audits = await auditCount(db);
      const cases: [string, string, string][] = [
        [first, theirs, u1],
        [first, mine, u2],
        [first, randomUUID(), u1],
        [first, "x", u1],
      ];
      for (const [agentId, rid, bearer] of cases)
        for (const decision of ["approve", "deny"]) {
          const r = await s.decide(agentId, rid, decision, bearer);
          expect([rid, r.status]).toEqual([rid, 404]);
          expect(await json(r)).toEqual({ error: "not_found" });
        }
      expect(
        (
          await s.call(
            "GET",
            `/v1/personal-agents/${first}/requests`,
            undefined,
            u2,
          )
        ).status,
      ).toBe(404);
      expect(await auditCount(db)).toBe(audits);
      expect(
        [...(await s.requests(first)), ...(await s.requests(second))].map(
          (r) => r.status,
        ),
      ).toEqual(["pending", "pending"]);
      expect(await s.routines()).toHaveLength(0);
    });

    test("a_filed_proposal_can_always_be_approved", async () => {
      for (const schedule of ACCEPTED_SCHEDULES) {
        await db.kysely.deleteFrom("app.automations").execute();
        await db.kysely.deleteFrom("app.personal_agents").execute();
        const s = await setup();
        const id = await s.agent();
        const rid = await s.propose(id, { ...MORNING, schedule });
        const r = await s.decide(id, rid, "approve");
        expect([schedule.kind, r.status]).toEqual([schedule.kind, 200]);
      }
    });

    test("request_times_come_from_the_clock", async () => {
      const s = await setup();
      const id = await s.agent();
      const filedAt = clock.now();
      const rid = await s.propose(id);
      clock.advance(60_000);
      const body = await json(await s.decide(id, rid, "deny"));
      expect(body.createdAt).toBe(new Date(filedAt).toISOString());
      expect(body.decidedAt).toBe(new Date(clock.now()).toISOString());
    });

    const NOTE = "The person prefers mornings.";
    const FULL =
      "This agent's memory is full. Edit the memory to make room, then ask again.";
    const memory = async (s: Awaited<ReturnType<typeof setup>>, id: string) => {
      const r = await s.call("GET", `/v1/personal-agents/${id}/memory`);
      expect(r.status).toBe(200);
      const body = await json(r);
      expect(accepts.personalAgentMemory(body)).toBe(true);
      return body;
    };
    const save = async (
      s: Awaited<ReturnType<typeof setup>>,
      id: string,
      notes: string,
      expectedVersion: number,
    ) =>
      expect(
        (
          await s.call("PUT", `/v1/personal-agents/${id}/memory`, {
            notes,
            expectedVersion,
          })
        ).status,
      ).toBe(200);
    /** Files one agent_remember call and returns its request id. */
    const remember = async (
      s: Awaited<ReturnType<typeof setup>>,
      id: string,
    ) => {
      const items = await s.turn(id, [
        toolLine("call_1", "agent_remember", { note: NOTE }),
      ]);
      // biome-ignore lint/style/noNonNullAssertion: the newest is last.
      const r = items.at(-1)!;
      expect(r.change).toEqual({ memoryNote: NOTE });
      return r.id;
    };

    test("approving_a_note_appends_it", async () => {
      const s = await setup();
      const id = await s.agent();
      const rid = await remember(s, id);
      expect((await s.decide(id, rid, "approve")).status).toBe(200);
      expect(await memory(s, id)).toMatchObject({
        notes: NOTE,
        version: 1,
        updatedBy: null,
      });
    });

    test("approving_twice_appends_once", async () => {
      const s = await setup();
      const id = await s.agent();
      const rid = await remember(s, id);
      const rs = await Promise.all([
        s.decide(id, rid, "approve"),
        s.decide(id, rid, "approve"),
      ]);
      expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
      const stale = rs.find((r) => r.status === 409) as Response;
      expect((await json(stale)).error).toBe("personal_agent_change_stale");
      expect(await memory(s, id)).toMatchObject({ notes: NOTE, version: 1 });
    });

    test("denying_a_note_changes_nothing", async () => {
      const s = await setup();
      const id = await s.agent();
      const rid = await remember(s, id);
      expect((await s.decide(id, rid, "deny")).status).toBe(200);
      expect(await memory(s, id)).toMatchObject({ notes: "", version: 0 });
    });

    /** A request whose note no longer fits: the memory holds 19,999 characters. */
    const full = async () => {
      const s = await setup();
      const id = await s.agent();
      const rid = await remember(s, id);
      await save(s, id, "x".repeat(19_999), 0);
      const r = await s.decide(id, rid, "approve");
      expect(r.status).toBe(409);
      expect(await json(r)).toEqual({
        error: "personal_agent_change_stale",
        message: FULL,
      });
      return { s, id, rid };
    };

    test("a_note_that_does_not_fit_stays_pending", async () => {
      const { s, id, rid } = await full();
      expect((await s.requests(id)).find((x) => x.id === rid)).toMatchObject({
        status: "pending",
        decidedAt: null,
      });
      expect(await memory(s, id)).toMatchObject({
        notes: "x".repeat(19_999),
        version: 1,
      });
    });

    test("a_note_fits_after_the_owner_makes_room", async () => {
      const { s, id, rid } = await full();
      await save(s, id, "Short.", 1);
      expect((await s.decide(id, rid, "approve")).status).toBe(200);
      expect(await memory(s, id)).toMatchObject({
        notes: `Short.\n${NOTE}`,
        version: 3,
        updatedBy: null,
      });
    });

    test("a_note_that_does_not_fit_can_be_denied", async () => {
      const { s, id, rid } = await full();
      expect((await s.decide(id, rid, "deny")).status).toBe(200);
      expect(await memory(s, id)).toMatchObject({
        notes: "x".repeat(19_999),
        version: 1,
      });
    });

    test("an_archived_agent_refuses_a_decision", async () => {
      const s = await setup();
      const id = await s.agent();
      const rid = await s.propose(id);
      expect((await s.call("DELETE", `/v1/personal-agents/${id}`)).status).toBe(
        200,
      );
      const r = await s.decide(id, rid, "approve");
      expect(r.status).toBe(409);
      expect((await json(r)).error).toBe("personal_agent_archived");
      expect(await s.requests(id)).toHaveLength(1);
    });
  },
);
