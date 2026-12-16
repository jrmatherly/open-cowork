import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { setDefaultBudget } from "../models/plans.js";
import { seedUser, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps } from "../testing/kit.js";
import { withModels } from "../testing/models.js";
import { ingestUsageRecord, priceOf, pruneUsageEvents } from "./ingest.js";

const DEF = {
  weeklyUsd: 50,
  dailyUsd: 20,
  concurrency: 3,
  weeklyReset: "Wed 13:00",
};

test("priceOf adds every bucket at its own rate", () => {
  const record = {
    uncached: 1000,
    cacheRead: 10_000,
    cacheWrite: 2000,
    nonReasoning: 500,
    reasoning: 100,
  };
  const price = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
  expect(priceOf(record, price)).toBeCloseTo(
    (1000 * 3 + 10_000 * 0.3 + 2000 * 3.75 + 600 * 15) / 1e6,
    10,
  );
});

forEachServerEngine("usage ingest", ({ db, config }) => {
  let KEY_U1 = "";
  async function setup() {
    for (const t of [
      "app.usage_events",
      "app.usage_daily",
      "app.model_prices",
      "app.llm_keys",
      "app.budgets",
      "app.personal_agents",
      "app.users",
    ] as const)
      await db.kysely.deleteFrom(t).execute();
    await seedUser(db, U1);
    const m = withModels(makeTestDeps({ db, config }));
    await setDefaultBudget(m.deps, DEF, { kind: "system" });
    await m.models.keys.ensureKey(U1);
    KEY_U1 = (await m.models.keys.getActiveKeyPlaintext(U1)) ?? "";
    // Fixture price for claude-sonnet-5-5: input 3, output 15, cache_read 0.3, cache_write 3.75 USD per 1M.
    await db.kysely
      .insertInto("app.model_prices")
      .values({
        model: "claude-sonnet-5-5",
        effective_from: new Date("2026-12-01T00:00:00Z"),
        input_per_mtok: "3",
        output_per_mtok: "15",
        cache_read_per_mtok: "0.3",
        cache_write_per_mtok: "3.75",
        source: "reference",
      })
      .execute();
    return m;
  }
  const rec = (o: Record<string, unknown> = {}) =>
    JSON.stringify({
      request_id: "r1",
      execution_id: "e1",
      timestamp: "2026-12-07T10:00:00Z",
      model: "claude-sonnet-5-5",
      api_key: KEY_U1,
      failed: false,
      token_breakdown: {
        input: {
          uncached_tokens: 1000,
          cache_read_tokens: 10000,
          cache_write_tokens: 0,
        },
        output: { non_reasoning_tokens: 500, reasoning_tokens: 100 },
      },
      ...o,
    });
  const events = () =>
    db.kysely
      .selectFrom("app.usage_events")
      .selectAll()
      .orderBy("id")
      .execute();
  const daily = () =>
    db.kysely.selectFrom("app.usage_daily").selectAll().execute();

  test("stores a priced event and rolls up the day", async () => {
    await setup();
    expect(await ingestUsageRecord(db, rec())).toBe("stored");
    const [e] = await events();
    expect(e).toMatchObject({
      user_id: U1,
      provider: "cpa",
      in_tok: expect.anything(),
      request_id: "r1",
      execution_id: "e1",
      failed: false,
    });
    expect(Number(e?.in_tok)).toBe(1000);
    expect(Number(e?.out_tok)).toBe(600);
    expect(Number(e?.reasoning_tok)).toBe(100);
    expect(Number(e?.cache_read_tok)).toBe(10_000);
    expect(new Date(e?.ts ?? 0).toISOString()).toBe("2026-12-07T10:00:00.000Z");
    expect(Number(e?.cost_usd)).toBeCloseTo(
      (1000 * 3 + 10000 * 0.3 + 600 * 15) / 1e6,
      8,
    );
    expect(JSON.stringify(e)).not.toContain(KEY_U1);
    const [d] = await daily();
    expect(d?.requests).toBe(1);
    expect(Number(d?.cache_tok)).toBe(10_000);
    expect(Number(d?.cost_usd)).toBeCloseTo(Number(e?.cost_usd), 8);
    expect(d?.unpriced_requests).toBe(0);
  });

  test("two records with the same request_id both store", async () => {
    await setup();
    expect(await ingestUsageRecord(db, rec())).toBe("stored");
    expect(await ingestUsageRecord(db, rec({ execution_id: "e2" }))).toBe(
      "stored",
    );
    expect(await events()).toHaveLength(2);
    expect((await daily())[0]?.requests).toBe(2);
  });

  test("a replayed execution_id is a duplicate and does not double the rollup", async () => {
    await setup();
    await ingestUsageRecord(db, rec());
    expect(await ingestUsageRecord(db, rec())).toBe("duplicate");
    expect((await daily())[0]?.requests).toBe(1);
  });

  test("a record with no execution_id is keyed by request_id and timestamp", async () => {
    await setup();
    expect(await ingestUsageRecord(db, rec({ execution_id: undefined }))).toBe(
      "stored",
    );
    expect(await ingestUsageRecord(db, rec({ execution_id: undefined }))).toBe(
      "duplicate",
    );
    expect((await events())[0]?.execution_id).toBe("r1:2026-12-07T10:00:00Z");
  });

  const seedAgent = async (userId: string) => {
    const id = randomUUID();
    await db.kysely
      .insertInto("app.personal_agents")
      .values({
        id,
        org_id: config.org.id,
        user_id: userId,
        name: "A",
        brief: "B",
      })
      .execute();
    return id;
  };

  test("tagged_usage_is_attributed", async () => {
    await setup();
    const agentId = await seedAgent(U1);
    expect(
      await ingestUsageRecord(db, rec({ user_agent: `ocw-agent/${agentId}` })),
    ).toBe("stored");
    expect((await events())[0]?.agent_id).toBe(agentId);
  });

  test("foreign_agent_tag_is_not_attributed", async () => {
    await setup();
    await seedUser(db, U2);
    const agentId = await seedAgent(U2);
    expect(
      await ingestUsageRecord(db, rec({ user_agent: `ocw-agent/${agentId}` })),
    ).toBe("stored");
    const [e] = await events();
    expect(e?.user_id).toBe(U1);
    expect(e?.agent_id).toBeNull();
  });

  test("untagged_usage_has_no_agent", async () => {
    await setup();
    await seedAgent(U1);
    await ingestUsageRecord(db, rec());
    await ingestUsageRecord(
      db,
      rec({ execution_id: "e2", user_agent: "opencode/2.5.1" }),
    );
    const rows = await events();
    expect(rows.map((e) => e.agent_id)).toEqual([null, null]);
  });

  test("agent_tag_with_sdk_suffix_parses", async () => {
    await setup();
    const agentId = await seedAgent(U1);
    await ingestUsageRecord(
      db,
      rec({ user_agent: `ocw-agent/${agentId} ai-sdk/5` }),
    );
    expect((await events())[0]?.agent_id).toBe(agentId);
  });

  test("non_uuid_agent_tag_is_ignored", async () => {
    await setup();
    expect(
      await ingestUsageRecord(db, rec({ user_agent: "ocw-agent/x'--" })),
    ).toBe("stored");
    expect((await events())[0]?.agent_id).toBeNull();
  });

  test("an unknown agent id stores no agent", async () => {
    await setup();
    expect(
      await ingestUsageRecord(
        db,
        rec({ user_agent: `ocw-agent/${randomUUID()}` }),
      ),
    ).toBe("stored");
    expect((await events())[0]?.agent_id).toBeNull();
  });

  test("a replayed tagged record is a duplicate and keeps its agent", async () => {
    await setup();
    const agentId = await seedAgent(U1);
    const tagged = rec({ user_agent: `ocw-agent/${agentId}` });
    expect(await ingestUsageRecord(db, tagged)).toBe("stored");
    expect(await ingestUsageRecord(db, tagged)).toBe("duplicate");
    expect(await events()).toHaveLength(1);
    expect((await events())[0]?.agent_id).toBe(agentId);
    expect((await daily())[0]?.requests).toBe(1);
  });

  test("a failed record stores failed true", async () => {
    await setup();
    await ingestUsageRecord(db, rec({ failed: true }));
    expect((await events())[0]?.failed).toBe(true);
  });

  test("refresh payloads are ignored and not logged as invalid", async () => {
    await setup();
    expect(await ingestUsageRecord(db, '{"refresh":true}')).toBe("ignored");
    expect(await ingestUsageRecord(db, '{"support_refresh":true}')).toBe(
      "ignored",
    );
    expect(await events()).toHaveLength(0);
  });

  test("a service key is foreign and stores nothing", async () => {
    await setup();
    expect(await ingestUsageRecord(db, rec({ api_key: "svc-main" }))).toBe(
      "foreign",
    );
    expect(
      await ingestUsageRecord(db, rec({ api_key: `ocw_k_${"z".repeat(43)}` })),
    ).toBe("foreign");
    expect(await events()).toHaveLength(0);
  });

  test("a revoked key's late record still counts", async () => {
    const m = await setup();
    await m.models.keys.revoke(U1, { kind: "system" });
    expect(await ingestUsageRecord(db, rec())).toBe("stored");
  });

  test("an unpriced model stores a null event cost and counts unpriced_requests", async () => {
    await setup();
    await ingestUsageRecord(db, rec());
    expect(
      await ingestUsageRecord(
        db,
        rec({ model: "mystery", execution_id: "e2" }),
      ),
    ).toBe("stored");
    expect(
      await ingestUsageRecord(
        db,
        rec({ model: "mystery", execution_id: "e3" }),
      ),
    ).toBe("stored");
    const mystery = (await daily()).find((d) => d.model === "mystery");
    expect(mystery?.cost_usd).not.toBeNull();
    expect(Number(mystery?.cost_usd)).toBe(0);
    expect(mystery?.unpriced_requests).toBe(2);
    expect(mystery?.requests).toBe(2);
    expect(
      (await events()).find((e) => e.model === "mystery")?.cost_usd,
    ).toBeNull();
  });

  test("an unpriced request keeps the day's priced cost and counts itself", async () => {
    await setup();
    await db.kysely
      .insertInto("app.model_prices")
      .values({
        model: "late",
        effective_from: new Date("2026-12-07T10:30:00Z"),
        input_per_mtok: "3",
        output_per_mtok: "15",
        source: "reference",
      })
      .execute();
    const at = (execution_id: string, timestamp: string) =>
      ingestUsageRecord(db, rec({ model: "late", execution_id, timestamp }));
    await at("p1", "2026-12-07T11:00:00Z");
    await at("u1", "2026-12-07T10:00:00Z");
    await at("p2", "2026-12-07T12:00:00Z");
    const [d] = await daily();
    expect(Number(d?.cost_usd)).toBeCloseTo(
      (2 * (1000 * 3 + 600 * 15)) / 1e6,
      8,
    );
    expect(d?.unpriced_requests).toBe(1);
    expect(d?.requests).toBe(3);
  });

  test("a day already stored with no total keeps no total", async () => {
    await setup();
    await db.kysely
      .insertInto("app.usage_daily")
      .values({
        day: "2026-12-07",
        user_id: U1,
        model: "claude-sonnet-5-5",
        requests: 4,
        in_tok: "0",
        out_tok: "0",
        cache_tok: "0",
        cost_usd: null,
        unpriced_requests: 1,
      })
      .execute();
    await ingestUsageRecord(db, rec());
    const [d] = await daily();
    expect(d?.cost_usd).toBeNull();
    expect(d?.requests).toBe(5);
    expect(d?.unpriced_requests).toBe(1);
  });

  test("a price row with source none counts as unpriced", async () => {
    await setup();
    await db.kysely
      .insertInto("app.model_prices")
      .values({
        model: "free-ish",
        effective_from: new Date("2026-12-01T00:00:00Z"),
        input_per_mtok: "0",
        output_per_mtok: "0",
        source: "none",
      })
      .execute();
    await ingestUsageRecord(db, rec({ model: "free-ish" }));
    expect((await events())[0]?.cost_usd).toBeNull();
    expect((await daily())[0]?.unpriced_requests).toBe(1);
  });

  test("a price that starts after the record does not apply", async () => {
    await setup();
    await db.kysely
      .insertInto("app.model_prices")
      .values({
        model: "claude-sonnet-5-5",
        effective_from: new Date("2026-12-08T00:00:00Z"),
        input_per_mtok: "300",
        output_per_mtok: "1500",
        source: "reference",
      })
      .execute();
    await ingestUsageRecord(db, rec());
    expect(Number((await events())[0]?.cost_usd)).toBeCloseTo(
      (1000 * 3 + 10000 * 0.3 + 600 * 15) / 1e6,
      8,
    );
  });

  test("malformed JSON is invalid and does not throw", async () => {
    await setup();
    expect(await ingestUsageRecord(db, "{")).toBe("invalid");
    expect(await ingestUsageRecord(db, rec({ timestamp: "yesterday" }))).toBe(
      "invalid",
    );
    expect(await ingestUsageRecord(db, rec({ model: 7 }))).toBe("invalid");
  });

  test("pruneUsageEvents drops events older than the window", async () => {
    await setup();
    const old = new Date(Date.now() - 100 * 86_400_000).toISOString();
    await ingestUsageRecord(db, rec({ timestamp: old, execution_id: "old" }));
    await ingestUsageRecord(
      db,
      rec({ timestamp: new Date().toISOString(), execution_id: "new" }),
    );
    expect(await pruneUsageEvents(db)).toBe(1);
    expect((await events()).map((e) => e.execution_id)).toEqual(["new"]);
  });
});
