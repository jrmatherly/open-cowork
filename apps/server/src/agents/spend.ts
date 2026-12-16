import { type Db, sql } from "@open-cowork/core";
import type { AgentRow } from "./view.js";

export type AgentSpend = { monthMicros: number; unpricedTokens: number };

/** B2: this UTC calendar month's attributed spend. `out_tok` already includes reasoning, so it is not added again. */
export async function agentMonthSpend(
  db: Db,
  agentId: string,
  now: Date,
): Promise<AgentSpend> {
  const r = await sql<{ month_micros: string; unpriced_tokens: string }>`
    select
      coalesce(round(sum(cost_usd) * 1000000), 0)::int8 as month_micros,
      coalesce(sum(in_tok + out_tok + cache_read_tok + cache_write_tok)
        filter (where cost_usd is null), 0)::int8 as unpriced_tokens
    from app.usage_events
    where agent_id = ${agentId}
      and ts >= date_trunc('month', ${now}::timestamptz, 'UTC')`.execute(
    db.kysely,
  );
  // biome-ignore lint/style/noNonNullAssertion: an aggregate always returns one row.
  const row = r.rows[0]!;
  return {
    monthMicros: Number(row.month_micros),
    unpricedTokens: Number(row.unpriced_tokens),
  };
}

export const isOverBudget = (
  a: Pick<AgentRow, "monthly_budget_micros">,
  s: AgentSpend,
): boolean =>
  a.monthly_budget_micros !== null && s.monthMicros >= a.monthly_budget_micros;
