import { forEachPostgresPair } from "@open-cowork/core/testing";
import { beforeAll, beforeEach, expect, test } from "vitest";
import { testAgents } from "../testing/agents.js";
import { lastAudit, seedUser, U1 } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import { appendNote, readMemory, writeMemory } from "./memory.js";

const actor = { userId: U1 };

forEachServerEngine("agent memory", ({ db, config, clock }) => {
  beforeAll(async () => {
    await seedUser(db, U1);
  });
  beforeEach(async () => {
    await db.kysely.deleteFrom("app.personal_agents").execute();
  });

  async function setup() {
    const { deps } = testAgents({ db, config, now: clock.now });
    // biome-ignore lint/style/noNonNullAssertion: testAgents sets it.
    const { agent } = await deps.agents!.service.create(
      { name: "Helper", brief: "Sort my inbox." },
      actor,
    );
    const lines: string[] = [];
    const mdeps = { db, now: clock.now, log: (l: string) => lines.push(l) };
    const write = (notes: string, expectedVersion: number) =>
      writeMemory(
        mdeps,
        agent.id,
        { notes, expectedVersion, updatedBy: U1, source: "edit" },
        actor,
      );
    const append = (note: string) =>
      appendNote(
        mdeps,
        agent.id,
        note,
        { updatedBy: null, source: "note" },
        actor,
      );
    return {
      id: agent.id,
      write,
      append,
      read: () => readMemory(db, agent.id),
    };
  }

  test("the_first_write_makes_version_1", async () => {
    const s = await setup();
    expect(await s.read()).toBeUndefined();
    const row = await s.write("Prefers mornings.", 0);
    expect(row).toMatchObject({
      agent_id: s.id,
      notes: "Prefers mornings.",
      version: 1,
      updated_by: U1,
    });
    expect(new Date(row.updated_at).getTime()).toBe(clock.now());
    expect(await s.read()).toMatchObject({
      notes: "Prefers mornings.",
      version: 1,
    });
  });

  test("a_stale_version_conflicts_and_changes_nothing", async () => {
    const s = await setup();
    await s.write("one", 0);
    await s.write("two", 1);
    for (const v of [0, 1, 3]) {
      await expect(s.write("stale", v)).rejects.toMatchObject({
        status: 409,
        code: "personal_agent_memory_conflict",
      });
    }
    expect(await s.read()).toMatchObject({ notes: "two", version: 2 });
  });

  test("expected_version_3_with_no_row_conflicts", async () => {
    const s = await setup();
    await expect(s.write("x", 3)).rejects.toMatchObject({
      status: 409,
      code: "personal_agent_memory_conflict",
    });
    expect(await s.read()).toBeUndefined();
  });

  test("append_joins_with_a_newline_and_bumps_the_version", async () => {
    const s = await setup();
    await s.write("first", 0);
    const row = await s.append("second");
    expect(row).toMatchObject({
      notes: "first\nsecond",
      version: 2,
      updated_by: null,
    });
  });

  test("append_to_empty_memory_has_no_leading_newline", async () => {
    const s = await setup();
    expect(await s.append("only")).toMatchObject({ notes: "only", version: 1 });
    await s.write("", 1);
    expect(await s.append("again")).toMatchObject({
      notes: "again",
      version: 3,
    });
  });

  test("append_past_20000_is_refused_and_changes_nothing", async () => {
    const s = await setup();
    await s.write("a".repeat(19_999), 0);
    await expect(s.append("b")).rejects.toMatchObject({
      status: 409,
      code: "personal_agent_memory_full",
    });
    expect(await s.read()).toMatchObject({ version: 1 });
    expect((await s.read())?.notes).toHaveLength(19_999);
  });

  test("each_write_is_audited_without_the_notes", async () => {
    const s = await setup();
    await s.write("secret plans", 0);
    expect(await lastAudit(db)).toMatchObject({
      action: "personal_agent.memory_write",
      targetType: "personal_agent",
      targetId: s.id,
      actorSub: U1,
      result: "ok",
      after: { source: "edit", version: 1, chars: 12 },
    });
    await s.append("more");
    const a = await lastAudit(db);
    expect(a?.after).toEqual({ source: "note", version: 2, chars: 17 });
    expect(JSON.stringify(a)).not.toContain("secret");
  });
});

forEachPostgresPair("agent memory on PostgreSQL", ({ a, b }) => {
  async function agentOn() {
    await seedUser(a, U1);
    await a.kysely
      .insertInto("app.orgs")
      .values({ id: "org-mem", slug: "org-mem", name: "Org" })
      .execute();
    const { id } = await a.kysely
      .insertInto("app.personal_agents")
      .values({ org_id: "org-mem", user_id: U1, name: "A", brief: "b" })
      .returning("id")
      .executeTakeFirstOrThrow();
    return id;
  }
  const on = (db: typeof a) => ({ db, now: () => Date.now(), log: () => {} });

  test("two_writes_at_one_version_make_one_winner", async () => {
    const id = await agentOn();
    const save = (db: typeof a, notes: string) =>
      writeMemory(
        on(db),
        id,
        { notes, expectedVersion: 0, updatedBy: U1, source: "edit" },
        actor,
      );
    const settled = await Promise.allSettled([
      save(a, "from a"),
      save(b, "from b"),
    ]);
    const won = settled.filter((s) => s.status === "fulfilled");
    const lost = settled.filter((s) => s.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect((lost[0] as PromiseRejectedResult).reason).toMatchObject({
      status: 409,
      code: "personal_agent_memory_conflict",
    });
    const winner = (won[0] as PromiseFulfilledResult<{ notes: string }>).value;
    expect(await readMemory(a, id)).toMatchObject({
      notes: winner.notes,
      version: 1,
    });
  });

  test("two_appends_at_once_keep_both_notes", async () => {
    const id = await agentOn();
    const add = (db: typeof a, note: string) =>
      appendNote(on(db), id, note, { updatedBy: null, source: "note" }, actor);
    await Promise.all([add(a, "from a"), add(b, "from b")]);
    const row = await readMemory(a, id);
    expect(row?.version).toBe(2);
    expect(row?.notes.split("\n").sort()).toEqual(["from a", "from b"]);
  });
});
