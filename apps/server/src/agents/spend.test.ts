import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, expect, test } from "vitest";
import { seedUser, U1 } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import { agentMonthSpend, isOverBudget } from "./spend.js";

const NOW = new Date("2026-12-15T09:00:00Z");

forEachServerEngine("agent month spend", ({ db, config }) => {
  let agentId = "";
  let otherId = "";
  beforeAll(() => seedUser(db, U1));
  beforeEach(async () => {
    await db.kysely.deleteFrom("app.usage_events").execute();
    await db.kysely.deleteFrom("app.personal_agents").execute();
    const seed = async () => {
      const id = randomUUID();
      await db.kysely
        .insertInto("app.personal_agents")
        .values({
          id,
          org_id: config.org.id,
          user_id: U1,
          name: "A",
          brief: "B",
        })
        .execute();
      return id;
    };
    agentId = await seed();
    otherId = await seed();
  });

  const usage = (
    ts: string,
    cost: string | null,
    o: { agent?: string; tok?: number } = {},
  ) =>
    db.kysely
      .insertInto("app.usage_events")
      .values({
        ts: new Date(ts),
        user_id: U1,
        model: "m",
        provider: "p",
        in_tok: o.tok ?? 1,
        out_tok: o.tok ?? 1,
        cache_read_tok: o.tok ?? 1,
        cache_write_tok: o.tok ?? 1,
        cost_usd: cost,
        agent_id: o.agent ?? agentId,
      })
      .execute();

  test("month_spend_sums_this_utc_month_only", async () => {
    await usage("2026-11-30T23:59:59Z", "5");
    await usage("2026-12-01T00:00:01Z", "0.25");
    await usage("2026-12-10T12:00:00Z", "1.000001");
    await usage("2026-12-10T12:00:00Z", "9", { agent: otherId });
    expect(await agentMonthSpend(db, agentId, NOW)).toEqual({
      monthMicros: 1_250_001,
      unpricedTokens: 0,
    });
  });

  test("unpriced_rows_count_tokens", async () => {
    await usage("2026-12-02T00:00:00Z", null, { tok: 10 });
    await usage("2026-12-03T00:00:00Z", null, { tok: 5 });
    await usage("2026-12-03T00:00:00Z", "2", { tok: 1000 });
    expect(await agentMonthSpend(db, agentId, NOW)).toEqual({
      monthMicros: 2_000_000,
      unpricedTokens: 60,
    });
    expect(await agentMonthSpend(db, randomUUID(), NOW)).toEqual({
      monthMicros: 0,
      unpricedTokens: 0,
    });
  });
});

test("over_budget_at_or_above_the_owner_budget", () => {
  const s = { monthMicros: 100, unpricedTokens: 0 };
  expect(isOverBudget({ monthly_budget_micros: null }, s)).toBe(false);
  expect(isOverBudget({ monthly_budget_micros: 101 }, s)).toBe(false);
  expect(isOverBudget({ monthly_budget_micros: 100 }, s)).toBe(true);
  expect(isOverBudget({ monthly_budget_micros: 0 }, s)).toBe(true);
});
