import { sql, type Transaction } from "kysely";

// new code: Wave 2 desktop notifications. created_at has no default so the service sets the stamp.
const statements = [
  sql`create table app.notifications (
    id uuid primary key default gen_random_uuid(),
    user_id text not null references app.users(id) on delete cascade,
    title text not null check (char_length(title) between 1 and 120),
    message text not null check (char_length(message) between 1 and 2000),
    dedupe text not null,
    source text not null check (source in ('tool', 'api')),
    client_kind text null check (client_kind in ('desktop', 'cli', 'workspace', 'automation')),
    subject_ref text null,
    desktop_claimed_at timestamptz null,
    created_at timestamptz not null
  )`,
  sql`create index notifications_user_created on app.notifications (user_id, created_at desc)`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
