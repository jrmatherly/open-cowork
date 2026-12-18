import { sql, type Transaction } from "kysely";

// new code: Wave 2 saved artifacts.
const statements = [
  sql`create table app.artifacts (
    id uuid primary key,
    owner_id text not null references app.users(id) on delete cascade,
    title text not null check (char_length(title) between 1 and 255),
    description text null check (char_length(description) <= 2000),
    html text not null check (octet_length(html) <= 524288),
    data text null,
    revision_id uuid not null,
    source text not null check (source in ('manual','scheduled')),
    on_dashboard boolean not null default false,
    retired_at timestamptz null,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    constraint artifacts_retired_unpinned check (retired_at is null or not on_dashboard)
  )`,
  sql`create unique index artifacts_owner_title on app.artifacts (owner_id, lower(title)) where retired_at is null`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
