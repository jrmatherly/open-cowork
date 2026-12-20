import { sql, type Transaction } from "kysely";

// new code: Wave 2 member requests (D71). One kind today; a later plan widens the checks in its own migration.
// No column defaults: the service sets the id and every timestamp.
const statements = [
  sql`create table app.member_requests (
    id uuid primary key,
    kind text not null check (kind in ('usage_reset')),
    user_id text not null references app.users(id) on delete cascade,
    status text not null check (status in ('pending', 'approved', 'denied', 'expired')),
    subject text not null check (char_length(subject) between 1 and 64),
    reason text not null check (char_length(reason) between 1 and 2000),
    detail jsonb not null,
    expires_at timestamptz null,
    created_at timestamptz not null,
    reviewed_by text null references app.users(id) on delete set null,
    reviewed_at timestamptz null,
    constraint member_requests_reviewed check ((status in ('approved', 'denied')) = (reviewed_at is not null))
  )`,
  sql`create unique index member_requests_one_pending on app.member_requests (user_id, kind) where status = 'pending'`,
  sql`create index member_requests_user on app.member_requests (user_id, created_at desc)`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
