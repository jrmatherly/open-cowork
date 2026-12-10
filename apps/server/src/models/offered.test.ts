import { expect, test } from "vitest";
import { seedUser, U1 } from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps } from "../testing/kit.js";
import { withModels } from "../testing/models.js";
import { UpstreamUnavailable } from "./errors.js";
import { listOfferedModels, workloadOrigin } from "./offered.js";
import { setDefaultBudget } from "./plans.js";

const DEF = {
  weeklyUsd: 50,
  dailyUsd: 20,
  concurrency: 3,
  weeklyReset: "Wed 13:00",
};
const price = (
  model_id: string,
  o: { source?: string; input?: number } = {},
) => ({
  model_id,
  input_per_1m: o.input ?? 1,
  output_per_1m: 2,
  source: o.source ?? "reference",
  in_models: true,
});

test("workloadOrigin is the public origin on port 10444", () => {
  expect(workloadOrigin("https://cowork.example.com")).toBe(
    "https://cowork.example.com:10444",
  );
  expect(workloadOrigin("https://cowork.example.com/")).toBe(
    "https://cowork.example.com:10444",
  );
});

forEachServerEngine("offered models", ({ db, config }) => {
  async function setup() {
    for (const t of [
      "app.llm_keys",
      "app.budgets",
      "app.model_prices",
      "app.users",
    ] as const)
      await db.kysely.deleteFrom(t).execute();
    await seedUser(db, U1);
    const m = withModels(makeTestDeps({ db, config }));
    m.billing.prices = m.cpa.models.map((id) => price(id));
    await setDefaultBudget(m.deps, DEF, { kind: "system" });
    return m;
  }
  const mirror = (
    model: string,
    input = 3,
    source: string | null = "reference",
    at = "2026-12-01T00:00:00Z",
  ) =>
    db.kysely
      .insertInto("app.model_prices")
      .values({
        model,
        effective_from: new Date(at),
        input_per_mtok: String(input),
        output_per_mtok: "15",
        source,
      })
      .execute();

  test("only priced models are offered", async () => {
    const { deps, cpa, billing } = await setup();
    cpa.models = ["a", "b", "c"];
    billing.prices = [
      price("a"),
      price("b", { source: "none" }),
      price("c", { input: 0 }),
    ];
    await deps.models.keys.ensureKey(U1);
    expect(await listOfferedModels(deps)).toEqual(["a"]);
  });

  test("listOfferedModels without a caller uses any live key, else the mirror", async () => {
    const { deps, cpa } = await setup();
    await mirror("mirror-a");
    await mirror("mirror-old", 3, "reference", "2026-11-01T00:00:00Z");
    await mirror("mirror-old", 0, "reference", "2026-12-02T00:00:00Z"); // its latest price is zero
    await mirror("mirror-none", 3, "none");
    expect(await listOfferedModels(deps)).toEqual(["mirror-a"]);
    expect(cpa.modelKeys).toHaveLength(0);
    await deps.models.keys.ensureKey(U1);
    const fresh = withModels(makeTestDeps({ db, config })); // a fresh cache
    fresh.billing.prices = fresh.cpa.models.map((id) => price(id));
    expect(await listOfferedModels(fresh.deps)).toEqual(fresh.cpa.models);
    expect(fresh.cpa.modelKeys).toEqual([
      await deps.models.keys.getActiveKeyPlaintext(U1),
    ]);
  });

  test("one 60 s cache, then the last good value when CPA fails", async () => {
    let t = Date.parse("2026-12-08T15:00:00Z");
    await setup();
    const m = withModels(makeTestDeps({ db, config }, { now: () => t }));
    m.billing.prices = m.cpa.models.map((id) => price(id));
    await m.models.keys.ensureKey(U1);
    const first = await m.models.offeredModels();
    t += 59_000;
    await m.models.offeredModels();
    expect(m.cpa.modelKeys).toHaveLength(1);
    t += 2_000;
    m.cpa.fail = new UpstreamUnavailable();
    const calls = m.cpa.calls;
    expect(await m.models.offeredModels()).toEqual(first);
    expect(m.cpa.calls).toBe(calls + 1); // past the cache, CPA was asked and failed
  });

  test("with no catalog, no last good value and no mirror it throws upstream_unavailable", async () => {
    const { deps, billing } = await setup();
    await deps.models.keys.ensureKey(U1);
    billing.fail = new UpstreamUnavailable();
    await expect(deps.models.offeredModels()).rejects.toMatchObject({
      status: 503,
      code: "upstream_unavailable",
    });
    expect(await listOfferedModels({ models: undefined })).toEqual([]);
  });

  test("with no live key and no mirror it throws no_model_keys, still an UpstreamUnavailable", async () => {
    const { deps, cpa } = await setup();
    const e = await deps.models.offeredModels().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(UpstreamUnavailable);
    expect(e).toMatchObject({ status: 503, code: "no_model_keys" });
    expect(cpa.modelKeys).toHaveLength(0);
  });

  test("an active key that never reached CPA is upstream_unavailable, not no_model_keys", async () => {
    const { deps, cpa } = await setup();
    cpa.fail = new UpstreamUnavailable();
    await deps.models.keys.ensureKey(U1).catch(() => {});
    await expect(deps.models.offeredModels()).rejects.toMatchObject({
      status: 503,
      code: "upstream_unavailable",
    });
  });
});
