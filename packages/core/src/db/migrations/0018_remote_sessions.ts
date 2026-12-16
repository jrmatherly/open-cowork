import { sql, type Transaction } from "kysely";

// new code: C3 remote sessions in the member's workspace, one row per session.
export async function up(trx: Transaction<unknown>): Promise<void> {
  await sql`create table app.remote_sessions (
    id text primary key check (id ~ '^ses_[A-Za-z0-9]{20,64}$'),
    user_id text not null references app.users(id) on delete cascade,
    title text not null check (char_length(title) between 1 and 120),
    state text not null constraint remote_sessions_state_check
      check (state in ('starting','running','waiting','idle','error')),
    version integer not null default 1,
    engine_created boolean not null default false,
    queued_text text null, queued_message_id text null,
    queued_at timestamptz null,
    last_message_id text null, delivered_at timestamptz null,
    waiting_for text null check (waiting_for in ('permission','question')),
    pending jsonb null,
    waiting_since timestamptz null,
    message_count integer null, preview text null, latest_step text null,
    error_code text null, error_message text null,
    observed_at timestamptz null,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    constraint remote_sessions_queue_check check ((queued_text is null) = (queued_message_id is null) and (queued_text is null) = (queued_at is null)),
    constraint remote_sessions_error_check check ((state = 'error') = (error_code is not null))
  )`.execute(trx);
  await sql`create index remote_sessions_user on app.remote_sessions (user_id, created_at desc)`.execute(
    trx,
  );
  await sql`create index remote_sessions_open on app.remote_sessions (state) where state in ('starting','running','waiting')`.execute(
    trx,
  );
}
