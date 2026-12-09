import { sql, type Transaction } from "kysely";

// The seed rewrites `scopes` on every start, so an admin's edit lives beside it, with the default it was saved against.
const statements = [
  sql`
    alter table app.upstream_providers
      add column scopes_override text[],
      add column scopes_override_base text[]`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
