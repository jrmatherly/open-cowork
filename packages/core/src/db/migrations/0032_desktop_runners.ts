import { sql, type Transaction } from "kysely";

// new code: Wave 3 desktop runners; a desktop-target session row is its own create command.
const statements = [
  sql`create table app.desktop_runners (
    id uuid primary key default gen_random_uuid(),
    user_id text not null references app.users(id) on delete cascade,
    runner_ref text not null check (char_length(runner_ref) between 8 and 80), -- the id the desktop chose
    session_id uuid null references app.sessions_desktop(id) on delete set null,
    capabilities text[] not null,
    platform text not null check (platform in ('darwin','win32','linux')),
    app_version text not null check (char_length(app_version) between 1 and 80),
    inventory jsonb null,
    access text null check (access in ('off','created')),
    access_chosen boolean null,
    access_reported_at timestamptz null,
    created_at timestamptz not null default now(),
    last_seen_at timestamptz not null default now(),
    revoked_at timestamptz null,
    unique (id, user_id) -- for the foreign key that keeps a task on its own member's computer
  )`,
  sql`create unique index desktop_runners_live on app.desktop_runners (user_id, runner_ref) where revoked_at is null`,
  sql`create table app.runner_tokens (
    sha256 bytea primary key check (octet_length(sha256) = 32), -- of the whole token, its head included
    runner_id uuid not null references app.desktop_runners(id) on delete cascade,
    created_at timestamptz not null default now(),
    first_used_at timestamptz null,
    expires_at timestamptz not null,
    revoked_at timestamptz null
  )`,
  sql`create index runner_tokens_runner on app.runner_tokens (runner_id) where revoked_at is null`,
  sql`alter table app.remote_sessions
    add column target text not null default 'cloud' check (target in ('cloud','desktop')),
    add column runner_id uuid null,
    add column runner_label text null check (char_length(runner_label) between 1 and 120),
    add column claimed_at timestamptz null,
    add column desktop_session_id text null check (char_length(desktop_session_id) between 1 and 240),
    add column desktop_workspace_id text null check (char_length(desktop_workspace_id) between 1 and 240),
    add constraint remote_sessions_runner_fkey foreign key (runner_id, user_id)
      references app.desktop_runners (id, user_id) on delete cascade,
    add constraint remote_sessions_runner_check check ((target = 'desktop') = (runner_id is not null)),
    add constraint remote_sessions_desktop_check check (target = 'desktop' or
      (runner_label is null and claimed_at is null and desktop_session_id is null and desktop_workspace_id is null)),
    add constraint remote_sessions_desktop_chat_check check (not (cloud_chat and target = 'desktop'))`,
  sql`create index remote_sessions_runner_queue on app.remote_sessions (runner_id) where target = 'desktop' and state = 'starting'`,
  sql`create table app.remote_session_requests (
    id text primary key check (id ~ '^req_[a-f0-9]{32}$'),
    session_id text not null references app.remote_sessions(id) on delete cascade,
    action text not null check (action in ('read','send','stop','answer')),
    input jsonb null,
    status text not null check (status in ('queued','claimed','done','failed','expired')),
    created_at timestamptz not null,
    claimed_at timestamptz null,
    completed_at timestamptz null,
    expires_at timestamptz not null
  )`,
  sql`create index remote_session_requests_queued on app.remote_session_requests (session_id) where status = 'queued'`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
