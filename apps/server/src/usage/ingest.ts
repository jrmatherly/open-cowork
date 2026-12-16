import { type Db, sql, withTx } from "@open-cowork/core";
import { z } from "zod";
import { lookupModelKey } from "../models/llm-keys.js";

export type IngestResult =
  | "stored"
  | "foreign"
  | "duplicate"
  | "invalid"
  | "ignored";

export type TokenCounts = {
  uncached: number;
  cacheRead: number;
  cacheWrite: number;
  nonReasoning: number;
  reasoning: number;
};

/** USD per 1M tokens. */
export type Price = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

/** USD for one record. CPA's token buckets do not overlap. */
export function priceOf(t: TokenCounts, p: Price): number {
  return (
    (t.uncached * p.input +
      t.cacheRead * p.cacheRead +
      t.cacheWrite * p.cacheWrite +
      (t.nonReasoning + t.reasoning) * p.output) /
    1e6
  );
}

const count = z.number().int().nonnegative().catch(0);

// CPA's queuedUsageDetail, only the fields stored here.
const UsageRecord = z.object({
  request_id: z.string().min(1),
  execution_id: z.string().min(1).optional(),
  timestamp: z.string().refine((s) => !Number.isNaN(Date.parse(s))),
  model: z.string().min(1),
  api_key: z.string(),
  failed: z.boolean().catch(false),
  user_agent: z.string().optional(),
  token_breakdown: z
    .object({
      input: z
        .object({
          uncached_tokens: count,
          cache_read_tokens: count,
          cache_write_tokens: count,
        })
        .partial()
        .default({}),
      output: z
        .object({ non_reasoning_tokens: count, reasoning_tokens: count })
        .partial()
        .default({}),
    })
    .default({ input: {}, output: {} }),
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The agent id in an `ocw-agent/<id>` User-Agent, or null unless it is a UUID. */
export function agentTagOf(ua: string | undefined): string | null {
  if (ua?.startsWith("ocw-agent/") !== true) return null;
  const id = ua.slice("ocw-agent/".length).split(/[ /]/, 1)[0] ?? "";
  // A non-UUID would fail the uuid-typed lookup and poison ingest.
  return UUID.test(id) ? id : null;
}

const isRefresh = (v: unknown) =>
  typeof v === "object" &&
  v !== null &&
  ((v as { refresh?: unknown }).refresh === true ||
    (v as { support_refresh?: unknown }).support_refresh === true);

export async function priceAt(
  db: Db,
  model: string,
  at: Date,
): Promise<Price | null> {
  const row = await db.kysely
    .selectFrom("app.model_prices")
    .select([
      "input_per_mtok",
      "output_per_mtok",
      "cache_read_per_mtok",
      "cache_write_per_mtok",
      "source",
    ])
    .where("model", "=", model)
    .where("effective_from", "<=", at)
    .orderBy("effective_from", "desc")
    .executeTakeFirst();
  // The plugin lists a model it cannot price as source none: unpriced, not free.
  if (row === undefined || row.source === "none") return null;
  return {
    input: Number(row.input_per_mtok),
    output: Number(row.output_per_mtok),
    cacheRead: Number(row.cache_read_per_mtok),
    cacheWrite: Number(row.cache_write_per_mtok),
  };
}

/**
 * One record from CPA's `usage` channel. Only keys open-cowork issued count;
 * revoked ones included, so late records still land. The event and its day's
 * rollup commit together, and a replayed `execution_id` changes nothing.
 */
export async function ingestUsageRecord(
  db: Db,
  raw: string,
): Promise<IngestResult> {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return "invalid";
  }
  if (isRefresh(json)) return "ignored";
  const parsed = UsageRecord.safeParse(json);
  if (!parsed.success) return "invalid";
  const r = parsed.data;
  const holder = await lookupModelKey(db, r.api_key);
  if (holder === null) return "foreign";

  const ts = new Date(r.timestamp);
  const t: TokenCounts = {
    uncached: r.token_breakdown.input.uncached_tokens ?? 0,
    cacheRead: r.token_breakdown.input.cache_read_tokens ?? 0,
    cacheWrite: r.token_breakdown.input.cache_write_tokens ?? 0,
    nonReasoning: r.token_breakdown.output.non_reasoning_tokens ?? 0,
    reasoning: r.token_breakdown.output.reasoning_tokens ?? 0,
  };
  const price = await priceAt(db, r.model, ts);
  const cost = price === null ? null : priceOf(t, price).toFixed(6);
  const out = t.nonReasoning + t.reasoning;
  const tag = agentTagOf(r.user_agent);
  // A tag counts only for the key holder's own agent, so a forged one moves no one else's spend.
  const agent =
    tag === null
      ? undefined
      : await db.kysely
          .selectFrom("app.personal_agents")
          .select("id")
          .where("id", "=", tag)
          .where("user_id", "=", holder.userId)
          .executeTakeFirst();

  return withTx(db, async (trx) => {
    const inserted = await trx
      .insertInto("app.usage_events")
      .values({
        ts,
        user_id: holder.userId,
        key_id: holder.llmKeyId,
        model: r.model,
        provider: "cpa",
        in_tok: String(t.uncached),
        out_tok: String(out),
        cache_read_tok: String(t.cacheRead),
        cache_write_tok: String(t.cacheWrite),
        reasoning_tok: String(t.reasoning),
        cost_usd: cost,
        request_id: r.request_id,
        // Without an execution id, the request and its time stand in for it.
        execution_id: r.execution_id ?? `${r.request_id}:${r.timestamp}`,
        failed: r.failed,
        agent_id: agent?.id ?? null,
      })
      .onConflict((oc) => oc.column("execution_id").doNothing())
      .returning("id")
      .executeTakeFirst();
    if (inserted === undefined) return "duplicate";
    const unpriced = cost === null ? 1 : 0;
    // The day's cost sums its priced requests; unpriced_requests says how many it misses.
    // A row stored null before this rule keeps null: its priced share is unknown.
    await sql`
      insert into app.usage_daily
        (day, user_id, model, requests, in_tok, out_tok, cache_tok, cost_usd, unpriced_requests)
      values ((${ts}::timestamptz at time zone 'UTC')::date, ${holder.userId}, ${r.model}, 1,
        ${t.uncached}, ${out}, ${t.cacheRead + t.cacheWrite}, ${cost ?? 0}::numeric, ${unpriced})
      on conflict (day, user_id, model) do update set
        requests = app.usage_daily.requests + 1,
        in_tok = app.usage_daily.in_tok + excluded.in_tok,
        out_tok = app.usage_daily.out_tok + excluded.out_tok,
        cache_tok = app.usage_daily.cache_tok + excluded.cache_tok,
        cost_usd = app.usage_daily.cost_usd + excluded.cost_usd,
        unpriced_requests = app.usage_daily.unpriced_requests + excluded.unpriced_requests`.execute(
      trx,
    );
    return "stored";
  });
}

/** Deletes events older than `days`; the daily rollup stays. */
export async function pruneUsageEvents(db: Db, days = 90): Promise<number> {
  const r = await db.kysely
    .deleteFrom("app.usage_events")
    .where("ts", "<", new Date(Date.now() - days * 86_400_000))
    .executeTakeFirst();
  return Number(r.numDeletedRows);
}
