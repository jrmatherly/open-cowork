import { sql, type Transaction } from "kysely";

// P8: the runtime state of an automation. org_id is not null with no default because nothing writes
// app.automations before P8, so the table is empty when this runs.
const statements = [
  sql`alter table app.automations
    add column org_id text not null references app.orgs(id),
    add column status text not null default 'ok'
      check (status in ('ok', 'suspended_no_key', 'suspended_access', 'invalid_model')),
    add column status_reason text,
    add column mcp_token_id uuid references app.mcp_tokens(id) on delete set null,
    add column rendered_hash text,
    add column created_by text,
    add unique (org_id, name)`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
