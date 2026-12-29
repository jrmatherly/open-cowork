import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, test } from "vitest";
import { forEachEngine, insert } from "../testing/index.js";
import { latestMigration } from "./migrate.js";

test("0038 is the latest migration", () => {
  expect(latestMigration).toBe("0038_computer_machine_key");
});

forEachEngine("schema 0017 personal agents", ({ db }) => {
  const owner = async () => {
    const u = randomUUID();
    await insert(db, "app.users", { id: u, email: `${u}@x.test`, name: u });
    const o = `org-${randomUUID()}`;
    await insert(db, "app.orgs", { id: o, slug: o, name: "Org" });
    return { user_id: u, org_id: o };
  };
  const agent = async (extra: Record<string, unknown> = {}) => {
    const id = randomUUID();
    await insert(db, "app.personal_agents", {
      id,
      ...(await owner()),
      name: "A",
      brief: "b",
      ...extra,
    });
    return id;
  };
  const turn = async (
    agent_id: string,
    extra: Record<string, unknown> = {},
  ) => {
    const id = randomUUID();
    await insert(db, "app.agent_turns", {
      id,
      agent_id,
      client_message_id: randomUUID(),
      message: "hi",
      ...extra,
    });
    return id;
  };
  const code = (e: unknown) => (e as { code?: string }).code;

  test("an agent row takes the defaults", async () => {
    const id = await agent();
    const r = await db.kysely
      .selectFrom("app.personal_agents")
      .select(["tool_policy", "archived_at", "monthly_budget_micros"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(r.tool_policy).toEqual({ connections: {}, tools: {} });
    expect(r.archived_at).toBeNull();
    expect(r.monthly_budget_micros).toBeNull();
  });

  test("name and brief lengths are checked", async () => {
    await agent({ name: "a".repeat(120), brief: "b".repeat(20000) });
    for (const extra of [
      { name: "" },
      { name: "a".repeat(121) },
      { brief: "" },
      { brief: "b".repeat(20001) },
    ])
      await expect(agent(extra)).rejects.toThrow(
        /personal_agents_(name|brief)_check/,
      );
  });

  test("the idempotency key is unique per owner", async () => {
    const o = await owner();
    const row = { ...o, name: "A", brief: "b" };
    await insert(db, "app.personal_agents", { ...row, idempotency_key: "k-1" });
    const dup = await insert(db, "app.personal_agents", {
      ...row,
      idempotency_key: "k-1",
    }).catch((e: unknown) => e);
    expect(code(dup)).toBe("23505");
    await insert(db, "app.personal_agents", row);
    await insert(db, "app.personal_agents", row);
    await agent({ idempotency_key: "k-1" });
  });

  test("a budget of 10^12 round-trips", async () => {
    const id = await agent({ monthly_budget_micros: 1_000_000_000_000 });
    const r = await db.kysely
      .selectFrom("app.personal_agents")
      .select("monthly_budget_micros")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(Number(r.monthly_budget_micros)).toBe(1_000_000_000_000);
  });

  test("one running turn per agent", async () => {
    const a = await agent();
    const first = await turn(a);
    const dup = await turn(a).catch((e: unknown) => e);
    expect(code(dup)).toBe("23505");
    expect(String((dup as Error).message)).toMatch(/agent_turns_one_running/);
    await db.kysely
      .updateTable("app.agent_turns")
      .set({ status: "succeeded", finished_at: new Date() })
      .where("id", "=", first)
      .execute();
    await turn(a);
    await turn(await agent());
  });

  test("a client message id is unique per agent", async () => {
    const a = await agent();
    await turn(a, { client_message_id: "m-1", status: "succeeded" });
    await expect(turn(a, { client_message_id: "m-1" })).rejects.toThrow(
      /agent_turns_client_message/,
    );
  });

  test("a turn can hold its token id", async () => {
    const t = await turn(await agent());
    const read = () =>
      db.kysely
        .selectFrom("app.agent_turns")
        .select("token_id")
        .where("id", "=", t)
        .executeTakeFirstOrThrow();
    expect((await read()).token_id).toBeNull();
    const tokenId = randomUUID();
    await db.kysely
      .updateTable("app.agent_turns")
      .set({ token_id: tokenId })
      .where("id", "=", t)
      .execute();
    expect((await read()).token_id).toBe(tokenId);
  });

  test("the owner's agents are found through the idempotency index", async () => {
    const { rows } = await sql<{ indexname: string }>`
      select indexname from pg_indexes
      where schemaname = 'app' and tablename = 'personal_agents'`.execute(
      db.kysely,
    );
    const names = rows.map((r) => r.indexname);
    expect(names).toContain("personal_agents_idempotency");
    expect(names).not.toContain("personal_agents_user");
  });

  test("a request is unique per turn and call", async () => {
    const a = await agent();
    const t = await turn(a);
    const req = {
      agent_id: a,
      turn_id: t,
      call_id: "call_1",
      summary: "s",
      change: JSON.stringify({ brief: "x" }),
    };
    await insert(db, "app.agent_requests", req);
    await expect(insert(db, "app.agent_requests", req)).rejects.toThrow(
      /agent_requests_call/,
    );
  });

  const automation = (
    o: { user_id: string; org_id: string },
    extra: Record<string, unknown> = {},
  ) => ({
    ...o,
    name: `a-${randomUUID().slice(0, 8)}`,
    cron: "0 7 * * *",
    prompt: "Summarise my day",
    model: "claude-sonnet-5-5",
    cronjob_name: `auto-${randomUUID()}`,
    ...extra,
  });

  test("an automation can name its agent", async () => {
    const o = await owner();
    const a = randomUUID();
    await insert(db, "app.personal_agents", {
      id: a,
      ...o,
      name: "A",
      brief: "b",
    });
    const withAgent = await db.kysely
      .insertInto("app.automations")
      .values(automation(o, { agent_id: a }))
      .returning("agent_id")
      .executeTakeFirstOrThrow();
    expect(withAgent.agent_id).toBe(a);
    const without = await db.kysely
      .insertInto("app.automations")
      .values(automation(o))
      .returning("agent_id")
      .executeTakeFirstOrThrow();
    expect(without.agent_id).toBeNull();
  });

  test("deleting a user removes their agents, turns, requests and agent routines", async () => {
    const o = await owner();
    const a = randomUUID();
    await insert(db, "app.personal_agents", {
      id: a,
      ...o,
      name: "A",
      brief: "b",
    });
    const t = await turn(a);
    await insert(db, "app.agent_requests", {
      agent_id: a,
      turn_id: t,
      call_id: "call_1",
      summary: "s",
      change: JSON.stringify({ brief: "x" }),
    });
    await insert(db, "app.automations", automation(o, { agent_id: a }));
    await db.kysely
      .deleteFrom("app.users")
      .where("id", "=", o.user_id)
      .execute();
    const count = async (q: ReturnType<typeof sql<{ n: number }>>) =>
      Number((await q.execute(db.kysely)).rows[0]?.n);
    expect(
      await count(
        sql`select count(*)::int as n from app.personal_agents where user_id = ${o.user_id}`,
      ),
    ).toBe(0);
    expect(
      await count(
        sql`select count(*)::int as n from app.agent_turns where agent_id = ${a}`,
      ),
    ).toBe(0);
    expect(
      await count(
        sql`select count(*)::int as n from app.agent_requests where agent_id = ${a}`,
      ),
    ).toBe(0);
    expect(
      await count(
        sql`select count(*)::int as n from app.automations where user_id = ${o.user_id}`,
      ),
    ).toBe(0);
  });
});
