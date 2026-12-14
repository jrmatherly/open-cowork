import { sql, type Transaction } from "kysely";

// Nothing ever wrote `disabled` keys or the three automation columns. A stray `disabled` row is revoked (the
// reconciler then removes it from CPA) so the narrower check can be added. The index serves the daily usage prune.
const statements = [
  sql`update app.llm_keys set status = 'revoked', revoked_at = coalesce(revoked_at, now()) where status = 'disabled'`,
  sql`alter table app.llm_keys drop constraint llm_keys_status_check`,
  sql`alter table app.llm_keys add constraint llm_keys_status_check check (status in ('active','revoked'))`,
  sql`alter table app.automations drop column mcp_scope, drop column last_run_at, drop column last_status`,
  sql`create index usage_events_ts on app.usage_events (ts)`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
