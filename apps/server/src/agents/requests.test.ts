import { randomUUID } from "node:crypto";
import { personalAgentChangeSchema } from "@open-cowork/contract";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { ACCEPTED_SCHEDULES, testAgents } from "../testing/agents.js";
import { seedUser, U1 } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import { changeOf, fileRequests, listRequests } from "./requests.js";
import { asOwner } from "./shares.js";
import type { TurnRow } from "./view.js";

// The input measured on OpenCode 2.5.1 (turn-output.test.ts, PROPOSE).
const PROPOSE_INPUT = {
  name: "Morning digest",
  instructions: "Summarise my inbox.",
  schedule: { kind: "daily", hour: 9, minute: 0, timezone: "America/Chicago" },
};
const propose = (input: unknown, id = "call_1") => ({
  id,
  tool: "agent_propose_routine",
  input,
});
const ROUTINES = [{ id: "r-1", name: "Inbox sweep" }];

describe("changeOf", () => {
  test("changeOf_maps_each_tool", () => {
    const p = changeOf(propose(PROPOSE_INPUT), ROUTINES);
    expect(p).toEqual({
      ok: true,
      summary: 'Add the routine "Morning digest".',
      change: {
        newRoutine: {
          name: "Morning digest",
          instructions: "Summarise my inbox.",
          schedule: {
            kind: "daily",
            timezone: "America/Chicago",
            hour: 9,
            minute: 0,
          },
        },
      },
    });
    if (!p.ok) throw new Error("not ok");
    expect(personalAgentChangeSchema.safeParse(p.change).success).toBe(true);
    for (const schedule of ACCEPTED_SCHEDULES) {
      const c = changeOf(propose({ ...PROPOSE_INPUT, schedule }), ROUTINES);
      expect(c.ok).toBe(true);
      if (c.ok)
        expect(personalAgentChangeSchema.safeParse(c.change).success).toBe(
          true,
        );
    }
    expect(
      changeOf(
        { id: "c", tool: "agent_pause_routine", input: { routineId: "r-1" } },
        ROUTINES,
      ),
    ).toEqual({
      ok: true,
      summary: 'Pause the routine "Inbox sweep".',
      change: { routineId: "r-1", active: false },
    });
    expect(
      changeOf(
        { id: "c", tool: "agent_set_brief", input: { brief: "  Triage.  " } },
        ROUTINES,
      ),
    ).toEqual({
      ok: true,
      summary: "Change what this agent does.",
      change: { brief: "Triage." },
    });
  });

  const remember = (input: unknown) => ({
    id: "c",
    tool: "agent_remember",
    input,
  });

  test("remember_becomes_a_memory_note_change", () => {
    const c = changeOf(
      remember({ note: "  The person prefers mornings.  " }),
      ROUTINES,
    );
    expect(c).toEqual({
      ok: true,
      summary: "Remember a note.",
      change: { memoryNote: "The person prefers mornings." },
    });
    if (!c.ok) throw new Error("not ok");
    expect(personalAgentChangeSchema.safeParse(c.change).success).toBe(true);
  });

  test("a_remembered_note_is_one_line", () => {
    expect(changeOf(remember({ note: "a\n\nb" }), ROUTINES)).toEqual({
      ok: true,
      summary: "Remember a note.",
      change: { memoryNote: "a b" },
    });
  });

  test("a_note_over_2000_characters_is_dropped", () => {
    expect(changeOf(remember({ note: "x".repeat(2_000) }), ROUTINES).ok).toBe(
      true,
    );
    expect(changeOf(remember({ note: "x".repeat(2_001) }), ROUTINES)).toEqual({
      ok: false,
      reason: "invalid_input",
    });
  });

  test("an_unstorable_note_is_dropped", () => {
    for (const note of ["a\u0000b", "a\ud800b", "   ", ""])
      expect(changeOf(remember({ note }), ROUTINES)).toEqual({
        ok: false,
        reason: "invalid_input",
      });
  });

  test("an_extra_key_is_dropped", () => {
    expect(changeOf(remember({ note: "n", brief: "b" }), ROUTINES)).toEqual({
      ok: false,
      reason: "invalid_input",
    });
  });

  test("changeOf_drops_what_it_cannot_apply", () => {
    const daily = (timezone: string) => ({
      ...PROPOSE_INPUT,
      schedule: { kind: "daily", timezone, hour: 9, minute: 0 },
    });
    const cases: [unknown, string][] = [
      [{ id: "c", tool: "bash", input: {} }, "unknown_tool"],
      [propose({}), "invalid_input"],
      [
        propose({
          ...PROPOSE_INPUT,
          schedule: { kind: "cron", cron: "* * *" },
        }),
        "schedule_refused",
      ],
      [
        propose({ ...PROPOSE_INPUT, instructions: "x".repeat(16_001) }),
        "invalid_input",
      ],
      [
        propose({
          ...PROPOSE_INPUT,
          schedule: { kind: "weekdays", timezone: "UTC", hour: 9, minute: 0 },
        }),
        "schedule_refused",
      ],
      [propose(daily("Mars/Olympus")), "schedule_refused"],
      [propose(daily("Local")), "schedule_refused"],
      [propose(daily("america/chicago")), "schedule_refused"],
      [
        { id: "c", tool: "agent_pause_routine", input: { routineId: "r-2" } },
        "unknown_routine",
      ],
      [
        { id: "c", tool: "agent_set_brief", input: { brief: "   " } },
        "invalid_input",
      ],
      // PostgreSQL stores neither in text or jsonb.
      [
        propose({ ...PROPOSE_INPUT, instructions: "a\u0000b" }),
        "invalid_input",
      ],
      [propose({ ...PROPOSE_INPUT, name: "a\ud800b" }), "invalid_input"],
      [
        { id: "c", tool: "agent_set_brief", input: { brief: "a\u0000b" } },
        "invalid_input",
      ],
      [
        { id: "c", tool: "agent_set_brief", input: { brief: "a\udc00b" } },
        "invalid_input",
      ],
    ];
    for (const [call, reason] of cases)
      expect(changeOf(call as never, ROUTINES)).toEqual({ ok: false, reason });
  });
});

forEachServerEngine("filing change requests", ({ db, config, clock }) => {
  beforeAll(async () => {
    await seedUser(db, U1);
  });
  beforeEach(async () => {
    await db.kysely.deleteFrom("app.automations").execute();
    await db.kysely.deleteFrom("app.personal_agents").execute();
  });

  async function setup() {
    const lines: string[] = [];
    const { deps } = testAgents({ db, config, now: clock.now });
    // biome-ignore lint/style/noNonNullAssertion: testAgents sets it.
    const automations = deps.automations!;
    // biome-ignore lint/style/noNonNullAssertion: testAgents sets it.
    const { agent } = await deps.agents!.service.create(
      { name: "Helper", brief: "Sort my inbox." },
      { userId: U1 },
    );
    const agentDeps = {
      db,
      config: deps.config,
      now: clock.now,
      log: (l: string) => lines.push(l),
      automations,
    };
    let n = 0;
    const turn = async (): Promise<TurnRow> =>
      (await db.kysely
        .insertInto("app.agent_turns")
        .values({
          agent_id: agent.id,
          client_message_id: `c-${n++}`,
          message: "m",
          status: "succeeded",
        })
        .returningAll()
        .executeTakeFirstOrThrow()) as unknown as TurnRow;
    const rows = () =>
      db.kysely
        .selectFrom("app.agent_requests")
        .selectAll()
        .where("agent_id", "=", agent.id)
        .execute();
    const file = (t: TurnRow, calls: ReturnType<typeof propose>[]) =>
      fileRequests(agentDeps, agent, t, calls);
    return { agent, turn, rows, file, lines };
  }

  test("fileRequests_is_idempotent", async () => {
    const s = await setup();
    const t = await s.turn();
    for (let i = 0; i < 3; i++) await s.file(t, [propose(PROPOSE_INPUT)]);
    const rows = await s.rows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      turn_id: t.id,
      call_id: "call_1",
      status: "pending",
      summary: 'Add the routine "Morning digest".',
    });
    expect(new Date(rows[0]?.created_at as Date).getTime()).toBe(clock.now());
  });

  test("a_turn_files_at_most_five_and_an_agent_holds_at_most_twenty_pending", async () => {
    const s = await setup();
    const seven = (prefix: string) =>
      Array.from({ length: 7 }, (_, i) =>
        propose(PROPOSE_INPUT, `${prefix}${i}`),
      );
    const first = await s.turn();
    await s.file(first, seven("a"));
    expect(await s.rows()).toHaveLength(5);
    for (let i = 0; i < 3; i++) await s.file(await s.turn(), seven(`b${i}`));
    expect((await s.rows()).filter((r) => r.status === "pending")).toHaveLength(
      20,
    );
    const late = await s.turn();
    await s.file(late, [propose(PROPOSE_INPUT, "late")]);
    expect(await s.rows()).toHaveLength(20);
    await db.kysely
      .updateTable("app.agent_requests")
      .set({ status: "denied" })
      .where("turn_id", "=", first.id)
      .where("call_id", "=", "a0")
      .execute();
    await s.file(late, [propose(PROPOSE_INPUT, "late")]);
    expect(await s.rows()).toHaveLength(21);
  });

  test("a_dropped_call_is_logged_without_its_input", async () => {
    const s = await setup();
    const secret = `Mars/${randomUUID()}`;
    await s.file(await s.turn(), [
      propose({
        ...PROPOSE_INPUT,
        schedule: { kind: "daily", timezone: secret, hour: 9, minute: 0 },
      }),
    ]);
    expect(await s.rows()).toHaveLength(0);
    expect(s.lines).toHaveLength(1);
    expect(s.lines[0]).toContain("agent_propose_routine");
    expect(s.lines[0]).toContain("schedule_refused");
    expect(s.lines[0]).not.toContain(secret);
    expect(s.lines[0]).not.toContain("Morning digest");
    expect(s.lines[0]).not.toContain("Summarise");
  });

  test("an_old_pending_request_stays_listed", async () => {
    const s = await setup();
    const t = await s.turn();
    const row = (i: number, status: "pending" | "denied") => ({
      agent_id: s.agent.id,
      turn_id: t.id,
      call_id: `c${i}`,
      summary: "s",
      change: JSON.stringify({ brief: "b" }),
      status,
      created_at: new Date(clock.now() + i * 1000),
    });
    await db.kysely
      .insertInto("app.agent_requests")
      .values([
        row(0, "pending"),
        ...Array.from({ length: 60 }, (_, i) => row(i + 1, "denied")),
      ])
      .execute();
    const list = await listRequests({ db }, asOwner(s.agent));
    expect(list).toHaveLength(50);
    expect(list[0]).toMatchObject({ call_id: "c0", status: "pending" });
    expect(list[1]?.call_id).toBe("c12");
    expect(list.at(-1)?.call_id).toBe("c60");
  });

  test("a_call_to_another_tool_is_not_a_proposal", async () => {
    const s = await setup();
    await s.file(await s.turn(), [
      { id: "w", tool: "websearch_search", input: { q: "x" } },
    ] as never);
    expect(await s.rows()).toHaveLength(0);
    expect(s.lines).toEqual([]);
  });
});
