import { sql, type Transaction } from "kysely";

// new code: Wave 2 cloud chat files and runs (D62).
const statements = [
  sql`create table app.cloud_chat_runs (
    id text primary key check (id ~ '^run_[a-f0-9]{32}$'),
    session_id text not null references app.remote_sessions(id) on delete cascade,
    message_id text not null,
    user_id text not null,
    model_id text null,
    status text null check (status in ('completed','failed','cancelled','unknown')),
    created_at timestamptz not null default now(),
    unique (session_id, message_id)
  )`,
  sql`create index cloud_chat_runs_session_created on app.cloud_chat_runs (session_id, created_at desc)`,
  sql`create table app.cloud_chat_files (
    session_id text not null references app.remote_sessions(id) on delete cascade,
    message_id text not null,
    idx smallint not null check (idx between 0 and 19),
    name text not null check (char_length(name) between 1 and 255),
    mime text not null check (char_length(mime) between 3 and 255),
    data bytea not null check (octet_length(data) <= 20971520),
    created_at timestamptz not null default now(),
    primary key (session_id, message_id, idx)
  )`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
