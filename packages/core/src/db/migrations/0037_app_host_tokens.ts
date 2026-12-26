import { sql, type Transaction } from "kysely";

// new code: Wave 3 app pages on the desktop (D108).
const statements = [
  sql`alter table app.mcp_tokens drop constraint mcp_tokens_client_kind_check`,
  sql`alter table app.mcp_tokens add constraint mcp_tokens_client_kind_check check (client_kind in ('desktop','cli','workspace','automation','artifact','app-host'))`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
