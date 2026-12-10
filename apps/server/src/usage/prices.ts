import { withTx } from "@open-cowork/core";
import type { ModelsDeps } from "../models/plans.js";

const EVERY_MS = 15 * 60_000;
const warnedNoKey = new WeakSet<object>();

type Rates = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  source: string;
};

// The columns are numeric(12,6): compare at that precision, or a finer price adds a row every run.
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const same = (a: Rates, b: Rates) =>
  r6(a.input) === r6(b.input) &&
  r6(a.output) === r6(b.output) &&
  r6(a.cacheRead) === r6(b.cacheRead) &&
  r6(a.cacheWrite) === r6(b.cacheWrite) &&
  a.source === b.source;

/**
 * Mirrors the plugin's prices for CPA's catalog into `model_prices`, adding a
 * row only when a model's price changed. Reading the catalog needs a client
 * key, so with no live key it skips the run, logging that once until a key appears.
 * Returns the rows added.
 */
export async function syncPrices(deps: ModelsDeps): Promise<number> {
  const { keys, billing } = deps.models;
  const key = await keys.anyLiveKeyPlaintext();
  if (key === null) {
    if (!warnedNoKey.has(deps.models)) {
      warnedNoKey.add(deps.models);
      deps.log("warn: price sync skipped: no model key yet");
    }
    return 0;
  }
  warnedNoKey.delete(deps.models);
  const prices = await billing.listPrices(
    await keys.options.cpa.listModels(key),
  );
  const at = new Date(deps.now());
  return withTx(deps.db, async (trx) => {
    let added = 0;
    for (const p of prices) {
      // The cache columns are not null; a model without cache rates bills cached tokens as input.
      const want: Rates = {
        input: p.input_per_1m,
        output: p.output_per_1m,
        cacheRead: p.cache_read_per_1m ?? p.input_per_1m,
        cacheWrite: p.cache_write_per_1m ?? p.input_per_1m,
        source: p.source,
      };
      const latest = await trx
        .selectFrom("app.model_prices")
        .select([
          "input_per_mtok",
          "output_per_mtok",
          "cache_read_per_mtok",
          "cache_write_per_mtok",
          "source",
        ])
        .where("model", "=", p.model_id)
        .orderBy("effective_from", "desc")
        .executeTakeFirst();
      if (
        latest !== undefined &&
        same(want, {
          input: Number(latest.input_per_mtok),
          output: Number(latest.output_per_mtok),
          cacheRead: Number(latest.cache_read_per_mtok),
          cacheWrite: Number(latest.cache_write_per_mtok),
          source: latest.source ?? "",
        })
      )
        continue;
      await trx
        .insertInto("app.model_prices")
        .values({
          model: p.model_id,
          effective_from: at,
          input_per_mtok: String(want.input),
          output_per_mtok: String(want.output),
          cache_read_per_mtok: String(want.cacheRead),
          cache_write_per_mtok: String(want.cacheWrite),
          source: want.source,
        })
        .onConflict((oc) => oc.columns(["model", "effective_from"]).doNothing())
        .execute();
      added += 1;
    }
    return added;
  });
}

/** Syncs now and every 15 minutes; a failed run logs its error name and waits for the next. */
export function startPriceSync(
  deps: ModelsDeps,
  intervalMs = EVERY_MS,
): () => void {
  const run = () =>
    syncPrices(deps).catch((e: unknown) =>
      deps.log(`warn: price sync ${e instanceof Error ? e.name : "error"}`),
    );
  void run();
  const timer = setInterval(() => void run(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
