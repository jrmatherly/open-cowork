import { expect, test } from "vitest";
import { setDefaultBudget } from "../models/plans.js";
import { seedUser, U1 } from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps } from "../testing/kit.js";
import { withModels } from "../testing/models.js";
import { syncPrices } from "./prices.js";

const DEF = {
  weeklyUsd: 50,
  dailyUsd: 20,
  concurrency: 3,
  weeklyReset: "Wed 13:00",
};

forEachServerEngine("price mirror", ({ db, config }) => {
  let t = Date.parse("2026-12-08T15:00:00Z");
  async function setup() {
    for (const tbl of [
      "app.model_prices",
      "app.llm_keys",
      "app.budgets",
      "app.users",
    ] as const)
      await db.kysely.deleteFrom(tbl).execute();
    await seedUser(db, U1);
    const m = withModels(makeTestDeps({ db, config }, { now: () => t }));
    await setDefaultBudget(m.deps, DEF, { kind: "system" });
    m.cpa.models = ["a", "b"];
    m.billing.prices = [
      {
        model_id: "a",
        input_per_1m: 3,
        output_per_1m: 15,
        cache_read_per_1m: 0.3,
        cache_write_per_1m: 3.75,
        source: "reference",
        in_models: true,
      },
      {
        model_id: "b",
        input_per_1m: 1,
        output_per_1m: 5,
        source: "reference",
        in_models: true,
      },
    ];
    return m;
  }
  const rows = () =>
    db.kysely
      .selectFrom("app.model_prices")
      .selectAll()
      .orderBy("model")
      .orderBy("effective_from")
      .execute();

  test("syncPrices writes plugin rows and fills a missing cache rate from input", async () => {
    const m = await setup();
    await m.models.keys.ensureKey(U1);
    expect(await syncPrices(m.deps)).toBe(2);
    const [a, b] = await rows();
    expect(a).toMatchObject({ model: "a", source: "reference" });
    expect(Number(a?.cache_read_per_mtok)).toBe(0.3);
    expect(Number(b?.input_per_mtok)).toBe(1);
    expect(Number(b?.cache_read_per_mtok)).toBe(1);
    expect(Number(b?.cache_write_per_mtok)).toBe(1);
    expect(new Date(a?.effective_from ?? 0).getTime()).toBe(t);
  });

  test("syncPrices adds a row only when a price changed", async () => {
    const m = await setup();
    await m.models.keys.ensureKey(U1);
    await syncPrices(m.deps);
    t += 60_000;
    expect(await syncPrices(m.deps)).toBe(0);
    m.billing.prices = m.billing.prices.map((p) =>
      p.model_id === "b" ? { ...p, output_per_1m: 6 } : p,
    );
    t += 60_000;
    expect(await syncPrices(m.deps)).toBe(1);
    expect((await rows()).filter((r) => r.model === "b")).toHaveLength(2);
  });

  test("a price finer than the column's six decimals does not add a row every run", async () => {
    const m = await setup();
    await m.models.keys.ensureKey(U1);
    m.billing.prices = [
      {
        model_id: "a",
        input_per_1m: 0.1234567,
        output_per_1m: 1,
        source: "reference",
        in_models: true,
      },
    ];
    expect(await syncPrices(m.deps)).toBe(1);
    t += 60_000;
    expect(await syncPrices(m.deps)).toBe(0);
  });

  test("syncPrices skips the run when no live key exists", async () => {
    const m = await setup();
    expect(await syncPrices(m.deps)).toBe(0);
    expect(m.cpa.modelKeys).toHaveLength(0);
    expect(await rows()).toHaveLength(0);
  });

  test("a skipped run logs once, not every run", async () => {
    const lines: string[] = [];
    const m = await setup();
    const deps = { ...m.deps, log: (l: string) => lines.push(l) };
    await syncPrices(deps);
    await syncPrices(deps);
    expect(lines).toEqual(["warn: price sync skipped: no model key yet"]);
  });
});
