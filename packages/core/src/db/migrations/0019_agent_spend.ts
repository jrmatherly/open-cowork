import { sql, type Transaction } from "kysely";

// new code: per-agent budgets. Spend is attributed to an agent from the usage stream, and an agent's
// routines can be suspended over budget. 0011 left the status check unnamed, so Postgres named it
// automations_status_check.
const statements = [
  sql`alter table app.usage_events
    add column agent_id uuid null references app.personal_agents(id) on delete set null`,
  sql`create index usage_events_agent_month on app.usage_events (agent_id, ts) where agent_id is not null`,
  sql`alter table app.automations drop constraint automations_status_check`,
  sql`alter table app.automations add constraint automations_status_check
    check (status in ('ok', 'suspended_no_key', 'suspended_access', 'invalid_model', 'suspended_over_budget'))`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
