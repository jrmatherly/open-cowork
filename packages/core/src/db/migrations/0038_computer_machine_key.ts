import { sql, type Transaction } from "kysely";

// new code: Wave 3 computers. Null until the computer reports a key.
const statements = [
  sql`alter table app.computers add column machine_key_sha256 bytea null check (octet_length(machine_key_sha256) = 32)`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
