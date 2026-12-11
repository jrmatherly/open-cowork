import { sql, type Transaction } from "kysely";

// What the authorize request asked for, so a later scope change can be told apart from a provider granting less. Null on rows from before this migration.
const statements = [
  sql`alter table app.upstream_connect_states add column requested_scopes text[]`,
  sql`alter table app.upstream_connections add column requested_scopes text[]`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
