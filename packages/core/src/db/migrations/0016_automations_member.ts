import { sql, type Transaction } from "kysely";

// `title` is what a member names an automation; `name` stays the unique slug. `archived_at` hides without deleting.
export async function up(trx: Transaction<unknown>): Promise<void> {
  await sql`alter table app.automations
    add column title text null constraint automations_title_check check (char_length(title) between 1 and 120),
    add column archived_at timestamptz null`.execute(trx);
}
