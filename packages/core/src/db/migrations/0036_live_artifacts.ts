import { sql, type Transaction } from "kysely";

// new code: Wave 3 live artifacts (D106).
const statements = [
  // text, not jsonb: a NUL in an argument would fail the insert.
  sql`alter table app.artifacts add column query text null`,
  sql`create table app.artifact_allows (
    artifact_id uuid not null references app.artifacts(id) on delete cascade,
    user_id text not null references app.users(id) on delete cascade,
    revision_id uuid not null,
    allowed_at timestamptz not null,
    primary key (artifact_id, user_id)
  )`,
  sql`alter table app.mcp_tokens drop constraint mcp_tokens_client_kind_check`,
  sql`alter table app.mcp_tokens add constraint mcp_tokens_client_kind_check check (client_kind in ('desktop','cli','workspace','automation','artifact'))`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
