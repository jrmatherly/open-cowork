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
  U3,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { accessTo } from "./shares.js";
import { agentBlockScopes } from "./tool-scopes.js";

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
    let u3: string;
    beforeAll(async () => {
      for (const u of [U1, U2, U3]) await seedUser(db, u);
      u1 = await createDesktopSessionRow(db, U1);
      u2 = await createDesktopSessionRow(db, U2);
      u3 = await createDesktopSessionRow(db, U3);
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
      /** One finished turn whose output holds `lines`, read by one pass; returns the requests its person sees. */
      const turn = async (
        agentId: string,
        lines: string[],
        who = U1,
        bearer = u1,
      ) => {
        const a = await accessTo(deps, agentId, who);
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
        return requests(agentId, bearer);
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
          canDecide: string[];
          requestedBy: { memberId: string; name: string };
          requestedByCaller: boolean;
          decidedBy: { memberId: string; name: string } | null;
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
      const detail = async (agentId: string, bearer = u1) =>
        (
          await json(
            await call("GET", "/v1/personal-agents", undefined, bearer),
          )
        ).items.find((d: { agent: { id: string } }) => d.agent.id === agentId);
      const share = async (agentId: string, who: string, role: string) =>
        expect(
          (
            await call("PUT", `/v1/personal-agents/${agentId}/shares/${who}`, {
              role,
            })
          ).status,
        ).toBe(200);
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
        share,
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

    type S = Awaited<ReturnType<typeof setup>>;
    /** U1's agent with U2 as a manager. */
    const managed = async () => {
      const s = await setup();
      const id = await s.agent();
      await s.share(id, U2, "manager");
      return { s, id };
    };
    /** A change sent by someone other than the owner; returns the request it became. */
    const asked = async (r: Response) => {
      expect(r.status).toBe(202);
      const body = await json(r);
      expect(accepts.personalAgentPendingChange(body)).toBe(true);
      return body.request;
    };
    const patch = (s: S, id: string, body: unknown, bearer = u2) =>
      s.call("PATCH", `/v1/personal-agents/${id}`, body, bearer);
    const rememberLine = (note: string, callId = "call_1") =>
      toolLine(callId, "agent_remember", { note });

    test("a_managers_patch_waits_for_the_owner", async () => {
      const { s, id } = await managed();
      const audits = await auditCount(db);
      const r = await asked(await patch(s, id, { brief: "Triage bugs." }));
      expect(r).toMatchObject({
        status: "pending",
        summary: "Change what this agent does.",
        requestedBy: { memberId: U2 },
        requestedByCaller: true,
        canDecide: [],
      });
      expect(await auditCount(db)).toBe(audits);
      expect((await s.detail(id)).revision.brief).toBe("Sort my inbox.");
      expect((await s.requests(id))[0]).toMatchObject({
        requestedBy: { memberId: U2 },
        requestedByCaller: false,
        canDecide: ["approve", "deny"],
      });
      const own = await s.decide(id, r.id, "approve", u2);
      expect(own.status).toBe(404);
      expect((await s.decide(id, r.id, "approve")).status).toBe(200);
      expect((await s.detail(id)).revision.brief).toBe("Triage bugs.");
      expect((await s.requests(id, u2))[0]).toMatchObject({
        status: "approved",
        decidedBy: { memberId: U1 },
      });
      const audit = await db.kysely
        .selectFrom("app.audit_log")
        .select("actor_sub")
        .where("action", "=", "personal_agent.update")
        .where("target_id", "=", id)
        .execute();
      expect(audit).toEqual([{ actor_sub: U1 }]);
    });

    test("a_patch_that_changes_nothing_files_nothing", async () => {
      const { s, id } = await managed();
      const { revision } = await s.detail(id);
      const r = await patch(s, id, {
        brief: revision.brief,
        toolPolicy: { connections: {}, tools: { c7: {} } },
      });
      expect(r.status).toBe(200);
      expect(accepts.personalAgentDetail(await json(r))).toBe(true);
      expect(await s.requests(id)).toEqual([]);
    });

    test("a_managers_rename_applies_and_a_mixed_patch_is_refused", async () => {
      const { s, id } = await managed();
      const mixed = await patch(s, id, { name: "New", brief: "b" });
      expect(mixed.status).toBe(400);
      expect(await json(mixed)).toEqual({
        error: "invalid_request",
        message: "Rename the agent on its own.",
      });
      expect((await s.detail(id)).agent.name).toBe("Agent");
      expect((await patch(s, id, { name: "New" })).status).toBe(200);
      expect((await s.detail(id)).agent.name).toBe("New");
      expect(await s.requests(id)).toEqual([]);
    });

    test("a_proposal_from_a_collaborators_chat_asks_them_first", async () => {
      const s = await setup();
      const id = await s.agent();
      await s.share(id, U2, "collaborator");
      await s.share(id, U3, "manager");
      const theirs = await s.turn(id, [rememberLine(NOTE)], U2, u2);
      expect(await s.requests(id)).toEqual([]);
      expect(await s.requests(id, u3)).toEqual([]);
      expect((await s.detail(id)).openRequestCount).toBe(0);
      expect(theirs).toHaveLength(1);
      expect(theirs[0]).toMatchObject({
        canDecide: ["approve", "deny"],
        requestedBy: { memberId: U2, name: "Agent" },
        requestedByCaller: true,
      });
      const rid = theirs[0]?.id as string;
      const yes = await s.decide(id, rid, "approve", u2);
      expect(yes.status).toBe(200);
      const body = await json(yes);
      expect(accepts.personalAgentRequest(body)).toBe(true);
      expect(body).toMatchObject({
        status: "pending",
        canDecide: [],
        decidedBy: null,
      });
      expect(await memory(s, id)).toMatchObject({ notes: "" });
      expect((await s.requests(id))[0]).toMatchObject({
        id: rid,
        requestedBy: { memberId: U2, name: U2 },
        canDecide: ["approve", "deny"],
      });
      // Nobody but the owner reads someone else's, confirmed or the owner's own.
      const owners = await s.turn(id, [rememberLine("Mine.")]);
      expect(owners).toHaveLength(2);
      expect(await s.requests(id, u3)).toEqual([]);
      expect((await s.requests(id, u2)).map((r) => r.id)).toEqual([rid]);
      expect((await s.decide(id, rid, "approve", u2)).status).toBe(404);
      expect((await s.decide(id, rid, "approve", u3)).status).toBe(404);
      expect((await s.decide(id, rid, "approve")).status).toBe(200);
      expect(await memory(s, id)).toMatchObject({ notes: NOTE });
    });

    test("a_refused_proposal_never_reaches_the_owner", async () => {
      const s = await setup();
      const id = await s.agent();
      await s.share(id, U2, "collaborator");
      const [r] = await s.turn(id, [rememberLine(NOTE)], U2, u2);
      const no = await s.decide(id, r?.id as string, "deny", u2);
      expect(no.status).toBe(200);
      expect(await json(no)).toMatchObject({
        status: "denied",
        decidedBy: { memberId: U2 },
        canDecide: [],
      });
      expect(await s.requests(id)).toEqual([]);
      expect((await s.detail(id)).openRequestCount).toBe(0);
      const again = await s.decide(id, r?.id as string, "approve", u2);
      expect(again.status).toBe(409);
      expect((await json(again)).error).toBe("personal_agent_change_stale");
      expect((await s.decide(id, r?.id as string, "approve")).status).toBe(404);
    });

    test("two_first_answers_at_once_count_once", async () => {
      const s = await setup();
      const id = await s.agent();
      await s.share(id, U2, "collaborator");
      const [r] = await s.turn(id, [rememberLine(NOTE)], U2, u2);
      const answers = await Promise.all([
        s.decide(id, r?.id as string, "approve", u2),
        s.decide(id, r?.id as string, "deny", u2),
      ]);
      expect(answers.filter((a) => a.status === 200)).toHaveLength(1);
      const row = await db.kysely
        .selectFrom("app.agent_requests")
        .select(["status", "awaiting_requester"])
        .executeTakeFirstOrThrow();
      expect(row).toEqual(
        answers[0]?.status === 200
          ? { status: "pending", awaiting_requester: false }
          : { status: "denied", awaiting_requester: true },
      );
    });

    test("the_owner_cannot_decide_a_request_still_with_the_person", async () => {
      const s = await setup();
      const id = await s.agent();
      await s.share(id, U2, "collaborator");
      const [r] = await s.turn(id, [rememberLine(NOTE)], U2, u2);
      for (const decision of ["approve", "deny"]) {
        const no = await s.decide(id, r?.id as string, decision);
        expect(no.status).toBe(404);
        expect(await json(no)).toEqual({ error: "not_found" });
      }
      expect((await s.requests(id, u2))[0]).toMatchObject({
        status: "pending",
        canDecide: ["approve", "deny"],
      });
    });

    test("a_person_has_ten_pending_and_does_not_use_up_anyone_elses", async () => {
      const { s, id } = await managed();
      await s.share(id, U3, "manager");
      for (let i = 0; i < 10; i++)
        await asked(await patch(s, id, { brief: `Brief ${i}` }));
      const full = await patch(s, id, { brief: "Brief 11" });
      expect(full.status).toBe(409);
      expect(await json(full)).toEqual({
        error: "personal_agent_change_limit",
        message: "You have too many changes waiting for an answer.",
      });
      expect(await s.turn(id, [rememberLine(NOTE)], U2, u2)).toHaveLength(10);
      await asked(await patch(s, id, { brief: "From U3" }, u3));
      expect(await s.turn(id, [rememberLine(NOTE)])).toHaveLength(12);
      // An answered change makes room again.
      const [first] = await s.requests(id, u2);
      await s.decide(id, first?.id as string, "deny");
      await asked(await patch(s, id, { brief: "Brief 11" }));
    });

    test("asking_for_the_same_change_again_answers_the_same_request", async () => {
      const { s, id } = await managed();
      const same = {
        toolPolicy: { connections: { gh: "ask" }, tools: { c7: { a: "ask" } } },
      };
      const first = await asked(await patch(s, id, same));
      for (let i = 0; i < 2; i++)
        expect((await asked(await patch(s, id, same))).id).toBe(first.id);
      expect(await s.requests(id)).toHaveLength(1);
      for (let i = 0; i < 9; i++)
        await asked(await patch(s, id, { brief: `Brief ${i}` }));
      expect((await patch(s, id, { brief: "Other" })).status).toBe(409);
      expect((await asked(await patch(s, id, same))).id).toBe(first.id);
      expect(await s.requests(id)).toHaveLength(10);
      // An answered one is no longer waiting, so asking again is a new request.
      await s.decide(id, first.id, "deny");
      expect((await asked(await patch(s, id, same))).id).not.toBe(first.id);
    });

    test("a_change_still_waiting_for_the_managers_own_yes_does_not_hide_theirs", async () => {
      const { s, id } = await managed();
      const line = toolLine("call_1", "agent_set_brief", { brief: "Triage." });
      const [unconfirmed] = await s.turn(id, [line], U2, u2);
      const r = await asked(await patch(s, id, { brief: "Triage." }));
      expect(r.id).not.toBe(unconfirmed?.id);
      expect((await s.requests(id)).map((x) => x.id)).toEqual([r.id]);
    });

    test("a_managers_stale_policy_does_not_undo_a_newer_block_or_ask", async () => {
      const { s, id } = await managed();
      const own = (toolPolicy: unknown) => patch(s, id, { toolPolicy }, u1);
      await own({ tools: { c7: { find: "allow", docs: "allow" } } });
      const stale = { find: "allow", docs: "allow" };
      const now = {
        connections: { gh: "block", jira: "ask" },
        tools: { c7: { ...stale, a: "block", send: "ask" } },
      };
      await own(now);
      // The manager's screen still shows the policy from before those.
      const unchanged = await patch(s, id, {
        toolPolicy: { connections: {}, tools: { c7: stale } },
      });
      expect(unchanged.status).toBe(200);
      expect(await s.requests(id)).toEqual([]);
      const r = await asked(
        await patch(s, id, {
          toolPolicy: {
            connections: {},
            tools: { c7: { ...stale, b: "block" } },
          },
        }),
      );
      expect((await s.decide(id, r.id, "approve")).status).toBe(200);
      const both = { ...now, tools: { c7: { ...now.tools.c7, b: "block" } } };
      expect((await s.detail(id)).revision.toolPolicy).toEqual(both);
      // Leaving out an allow is a real change.
      const { docs: _, ...kept } = both.tools.c7;
      const removal = { ...both, tools: { c7: kept } };
      const r2 = await asked(await patch(s, id, { toolPolicy: removal }));
      expect((await s.decide(id, r2.id, "approve")).status).toBe(200);
      expect((await s.detail(id)).revision.toolPolicy).toEqual(removal);
    });

    test("a_manager_who_allows_only_chosen_tools_keeps_the_connection_refused", async () => {
      const { s, id } = await managed();
      const off = {
        connections: { gh: "block" },
        tools: { gh: { send: "ask", read: "block" } },
      };
      await patch(s, id, { toolPolicy: off }, u1);
      // What the client's nextAgentToolPolicy sends for one tool turned on in a connection that is off: `send` is gone.
      const r = await asked(
        await patch(s, id, {
          toolPolicy: {
            connections: { gh: "ask" },
            tools: { gh: { read: "block", list: "allow" } },
          },
        }),
      );
      expect((await s.decide(id, r.id, "approve")).status).toBe(200);
      expect((await s.detail(id)).revision.toolPolicy).toEqual({
        connections: { gh: "ask" },
        tools: { gh: { send: "ask", read: "block", list: "allow" } },
      });
      // The connection's own scope refuses every tool of it, so the entry that stays changes nothing.
      expect(await agentBlockScopes(db, `automation:${id}`, ["gh"])).toContain(
        "block-backend:gh",
      );
    });

    test("two_tool_changes_from_a_manager_both_apply", async () => {
      const { s, id } = await managed();
      const docs = { connections: {}, tools: { c7: { docs: "block" } } };
      const find = { connections: {}, tools: { c7: { find: "block" } } };
      // Each is built from the current policy, which a 202 leaves as it was.
      const a = await asked(await patch(s, id, { toolPolicy: docs }));
      const b = await asked(await patch(s, id, { toolPolicy: find }));
      expect(a.summary).toBe("Change the tool settings.");
      expect(b.change).toEqual({ toolPolicy: find });
      for (const r of [a, b])
        expect((await s.decide(id, r.id, "approve")).status).toBe(200);
      expect((await s.detail(id)).revision.toolPolicy).toEqual({
        connections: {},
        tools: { c7: { docs: "block", find: "block" } },
      });
    });

    test("a_tool_change_does_not_undo_a_later_block", async () => {
      const { s, id } = await managed();
      const r = await asked(
        await patch(s, id, {
          toolPolicy: { connections: {}, tools: { c7: { docs: "block" } } },
        }),
      );
      await patch(s, id, { toolPolicy: { connections: { gh: "block" } } }, u1);
      const both = {
        connections: { gh: "block" },
        tools: { c7: { docs: "block" } },
      };
      expect((await s.requests(id))[0]?.change).toEqual({ toolPolicy: both });
      expect((await s.decide(id, r.id, "approve")).status).toBe(200);
      expect((await s.detail(id)).revision.toolPolicy).toEqual(both);
    });

    test("a_tool_change_that_no_longer_fits_is_stale_and_stays_pending", async () => {
      const { s, id } = await managed();
      const blocks = (prefix: string, n: number) =>
        Object.fromEntries(
          Array.from({ length: n }, (_, i) => [`${prefix}${i}`, "block"]),
        );
      const r = await asked(
        await patch(s, id, { toolPolicy: { tools: { a: blocks("a", 101) } } }),
      );
      await patch(
        s,
        id,
        { toolPolicy: { tools: { b: blocks("b", 100) } } },
        u1,
      );
      const no = await s.decide(id, r.id, "approve");
      expect(no.status).toBe(409);
      expect((await json(no)).error).toBe("personal_agent_change_stale");
      const row = await db.kysely
        .selectFrom("app.agent_requests")
        .select("status")
        .executeTakeFirstOrThrow();
      expect(row.status).toBe("pending");
      expect((await s.detail(id)).revision.toolPolicy.tools.a).toBeUndefined();
    });

    test("every_change_kind_applies", async () => {
      const { s, id } = await managed();
      const base = `/v1/personal-agents/${id}`;
      const routine = await routineId(s, id);
      const evening = { ...MORNING.schedule, hour: 18 };
      const policy = { connections: { gh: "block" }, tools: {} };
      const cases: [string, () => Promise<{ id: string }>, unknown][] = [
        [
          "newRoutine",
          async () =>
            asked(
              await s.call(
                "POST",
                `${base}/routines`,
                { ...MORNING, name: "Second" },
                u2,
              ),
            ),
          {
            summary: 'Add the routine "Second".',
            change: { newRoutine: { ...MORNING, name: "Second" } },
          },
        ],
        [
          "routineId",
          async () =>
            asked(
              await s.call(
                "PATCH",
                `${base}/routines/${routine}`,
                // The name is the stored one, so it is no part of the change.
                {
                  name: MORNING.name,
                  instructions: "Only bugs.",
                  schedule: evening,
                  active: false,
                },
                u2,
              ),
            ),
          {
            summary: 'Change the routine "Morning digest".',
            change: {
              routineId: routine,
              instructions: "Only bugs.",
              schedule: evening,
              active: false,
            },
          },
        ],
        [
          "brief and toolPolicy",
          async () =>
            asked(await patch(s, id, { brief: "New.", toolPolicy: policy })),
          { change: { brief: "New.", toolPolicy: policy } },
        ],
        [
          "memoryNote",
          async () => {
            const items = await s.turn(id, [rememberLine(NOTE)], U2, u2);
            // biome-ignore lint/style/noNonNullAssertion: the only one they may answer.
            const r = items.find((x) => x.canDecide.length > 0)!;
            expect((await s.decide(id, r.id, "approve", u2)).status).toBe(200);
            return r;
          },
          { change: { memoryNote: NOTE } },
        ],
      ];
      for (const [kind, file, expected] of cases) {
        const r = await file();
        expect([kind, r]).toMatchObject([kind, expected]);
        const ok = await s.decide(id, r.id, "approve");
        expect([kind, ok.status]).toEqual([kind, 200]);
        expect(accepts.personalAgentRequest(await json(ok))).toBe(true);
      }
      const rows = await s.routines();
      expect(rows.find((r) => r.title === "Second")).toMatchObject({
        user_id: U1,
        created_by: U1,
        prompt: MORNING.instructions,
      });
      expect(rows.find((r) => r.id === routine)).toMatchObject({
        title: "Morning digest",
        prompt: "Only bugs.",
        cron: "0 18 * * *",
        enabled: false,
      });
      const d = await s.detail(id);
      expect(d.revision).toMatchObject({ brief: "New.", toolPolicy: policy });
      expect(await memory(s, id)).toMatchObject({ notes: NOTE });
    });

    test("a_routine_change_that_could_not_apply_is_refused_when_it_is_asked", async () => {
      const { s, id } = await managed();
      const routine = await routineId(s, id);
      const before = await s.requests(id);
      const base = `/v1/personal-agents/${id}/routines`;
      const zone = { ...MORNING.schedule, timezone: "Mars/Olympus" };
      const model = { providerId: "ocw-llms", modelId: "m1" };
      for (const bad of [
        { schedule: zone },
        { schedule: { kind: "cron" } },
        { instructions: "  " },
        { instructions: "x".repeat(16_001) },
        { instructions: "a\u0000b" },
        { name: "a\ud800b" },
      ]) {
        const add = await s.call("POST", base, { ...MORNING, ...bad }, u2);
        const edit = await s.call("PATCH", `${base}/${routine}`, bad, u2);
        for (const r of [add, edit]) {
          expect([bad, r.status]).toEqual([bad, 400]);
          expect((await json(r)).error).toBe("invalid_request");
        }
      }
      const picked = await s.call("POST", base, { ...MORNING, model }, u2);
      expect(picked.status).toBe(400);
      const run = await s.call("POST", `/v1/personal-agents/${id}/run`, {});
      expect(run.status).toBe(202);
      const same = await s.call("PATCH", `${base}/${routine}`, MORNING, u2);
      expect(same.status).toBe(200);
      const body = await json(same);
      expect(accepts.automationDetail(body)).toBe(true);
      // Nor does the answer show the run the owner started.
      expect(body.latestRun).toBeNull();
      expect(await s.requests(id)).toEqual(before);
    });

    test("a_request_about_another_agents_routine_is_404", async () => {
      const { s, id } = await managed();
      const other = await s.agent();
      const theirs = await routineId(s, other);
      await db.kysely
        .updateTable("app.agent_requests")
        .set({ status: "denied" })
        .execute();
      const rename = (rid: string) =>
        s.call(
          "PATCH",
          `/v1/personal-agents/${id}/routines/${rid}`,
          { name: "Mine" },
          u2,
        );
      for (const rid of [theirs, randomUUID(), "x"])
        expect([rid, (await rename(rid)).status]).toEqual([rid, 404]);
      const own = await s.service.create(
        { ...plain(U1), agentId: id },
        { userId: U1 },
      );
      await s.service.archive(own.id, { userId: U1 });
      expect((await rename(own.id)).status).toBe(404);
      expect(await s.requests(id)).toEqual([]);
    });

    test("the_count_is_only_what_the_caller_can_answer", async () => {
      const s = await setup();
      const id = await s.agent();
      await s.share(id, U2, "collaborator");
      await s.share(id, U3, "manager");
      const counts = async () =>
        Promise.all(
          [u1, u2, u3].map(
            async (b) => (await s.detail(id, b)).openRequestCount,
          ),
        );
      const [r] = await s.turn(id, [rememberLine(NOTE)], U2, u2);
      expect(await counts()).toEqual([0, 1, 0]);
      await s.decide(id, r?.id as string, "approve", u2);
      expect(await counts()).toEqual([1, 0, 0]);
      await asked(await patch(s, id, { brief: "New." }, u3));
      expect(await counts()).toEqual([2, 0, 0]);
    });

    test("a_removed_persons_unanswered_proposal_stays_hidden", async () => {
      const s = await setup();
      const id = await s.agent();
      await s.share(id, U2, "collaborator");
      const [r] = await s.turn(id, [rememberLine(NOTE)], U2, u2);
      await s.call("DELETE", `/v1/personal-agents/${id}/shares/${U2}`);
      expect((await s.decide(id, r?.id as string, "approve", u2)).status).toBe(
        404,
      );
      expect(await s.requests(id)).toEqual([]);
    });
  },
);
