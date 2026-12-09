import { sql, type Transaction } from "kysely";

const statements = [
  // CPA's caller scope for the key, so plugin rows map back to it without decrypting.
  sql`alter table app.llm_keys add column caller_scope text unique`,
  sql`alter table app.budgets add column kb_plan_id text, add column weekly_reset text`,
  sql`alter table app.model_prices add column source text`,
  // One CPA request retried on another credential emits one record per attempt: same request_id, its own execution_id.
  sql`
    alter table app.usage_events
      add column reasoning_tok bigint not null default 0,
      add column execution_id text unique,
      add column failed boolean not null default false,
      drop constraint usage_events_request_id_key,
      alter column cost_usd drop default,
      alter column cost_usd drop not null`,
  sql`create index usage_events_request_id on app.usage_events (request_id)`,
  // A null cost is an unpriced model: no total rather than a wrong one.
  sql`
    alter table app.usage_daily
      alter column cost_usd drop default,
      alter column cost_usd drop not null,
      add column unpriced_requests int not null default 0`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
