import { type Db, OCW_PROVIDER_ID, sql } from "@open-cowork/core";
import type { ServerDeps } from "../deps.js";
import { CpaAuthFailed, UpstreamUnavailable } from "./errors.js";
import type { BillingClient, CpaKeysPort, LlmKeyService } from "./llm-keys.js";

export { OCW_PROVIDER_ID };
/** The list id; the desktop keys its provider by it, so its models are `lpr_ocw_llms/<model>`. */
export const OCW_DESKTOP_PROVIDER_ID = "lpr_ocw_llms";
export const OCW_LLM_PUBLIC_PATH = "/llm/v1";
export const OCW_WORKLOAD_PORT = 10444;

/** The public origin on the workload port, which in-cluster workloads reach models and tools through. */
export function workloadOrigin(publicUrl: string): string {
  const u = new URL(publicUrl);
  u.port = String(OCW_WORKLOAD_PORT);
  return u.origin;
}

const CACHE_MS = 60_000;

/** The price mirror: each model whose latest price is set and above zero. */
async function mirrorModels(db: Db, now: Date): Promise<string[]> {
  const r = await sql<{ model: string }>`
    select model from (
      select distinct on (model) model, input_per_mtok, source
      from app.model_prices
      where effective_from <= ${now}
      order by model, effective_from desc
    ) latest
    where source is distinct from 'none' and input_per_mtok > 0
    order by model`.execute(db.kysely);
  return r.rows.map((x) => x.model);
}

async function anyActiveKey(db: Db): Promise<boolean> {
  const r = await sql`
    select 1 from app.llm_keys where status = 'active' limit 1`.execute(
    db.kysely,
  );
  return r.rows.length > 0;
}

/**
 * The models on offer: CPA's catalog as `key` sees it, kept to those the
 * plugin prices above zero. Without `key` it uses any live key. One 60 s cache
 * for every caller, on purpose: today every key sees the same catalog. Key
 * the cache per caller if CPA ever restricts models per key. When CPA or the
 * plugin fails, or nothing is priced, it serves the last good list, then the
 * price mirror, and with neither throws
 * `UpstreamUnavailable` (`no_model_keys` when no one holds a key yet): an
 * empty list would erase the desktop's models.
 */
export function makeOfferedModels(o: {
  cpa: CpaKeysPort;
  billing: BillingClient;
  keys: LlmKeyService;
  db: Db;
  now: () => number;
}): (key?: string) => Promise<string[]> {
  let cached: { at: number; ids: string[] } | null = null;
  let lastGood: string[] = [];
  return async (key) => {
    if (cached !== null && o.now() - cached.at < CACHE_MS) return cached.ids;
    let noKey = false;
    try {
      const k = key ?? (await o.keys.anyLiveKeyPlaintext());
      noKey = k === null;
      if (k !== null) {
        const ids = await o.cpa.listModels(k);
        const priced = new Set(
          (await o.billing.listPrices(ids))
            .filter((p) => p.source !== "none" && p.input_per_1m > 0)
            .map((p) => p.model_id),
        );
        const offered = ids.filter((id) => priced.has(id));
        if (offered.length > 0) {
          cached = { at: o.now(), ids: offered };
          lastGood = offered;
          return offered;
        }
      }
    } catch (e) {
      if (!(e instanceof UpstreamUnavailable || e instanceof CpaAuthFailed))
        throw e;
    }
    if (lastGood.length > 0) return lastGood;
    const mirror = await mirrorModels(o.db, new Date(o.now()));
    if (mirror.length > 0) return mirror;
    // An active key that was never pushed means CPA or the plugin failed, not that no one has a key.
    if (noKey && !(await anyActiveKey(o.db))) {
      throw new UpstreamUnavailable("no_model_keys");
    }
    throw new UpstreamUnavailable();
  };
}

/** The models on offer with no caller at hand; empty when models are not configured. */
export async function listOfferedModels(
  deps: Pick<ServerDeps, "models">,
): Promise<string[]> {
  return (await deps.models?.offeredModels()) ?? [];
}
