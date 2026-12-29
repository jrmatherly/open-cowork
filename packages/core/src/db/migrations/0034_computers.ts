import { sql, type Transaction } from "kysely";

// new code: Wave 3 computers. The composite foreign keys keep a grant or a command inside one member.
const statements = [
  sql`create table app.computers (
    id uuid primary key default gen_random_uuid(),
    user_id text not null references app.users(id) on delete cascade,
    runner_ref text not null, -- the id the desktop chose, without an org suffix
    label text not null check (char_length(label) between 1 and 80),
    renamed_at timestamptz null, -- once set, a report no longer overwrites the label
    platform text null check (platform in ('darwin','win32','linux')),
    app_version text null,
    session_id text null, -- the desktop session that last reported
    access_choice text null check (access_choice in ('allow','off')),
    last_seen_at timestamptz null,
    last_poll_at timestamptz null,
    disconnected_at timestamptz null,
    removed_at timestamptz null,
    created_at timestamptz not null,
    constraint computers_member_key unique (user_id, id)
  )`,
  sql`create unique index computers_live_runner on app.computers (user_id, runner_ref) where removed_at is null`,
  sql`create table app.computer_grants (
    user_id text not null,
    target_id uuid not null,
    source_id uuid not null,
    folders text[] not null,
    writable_folders text[] not null,
    reported_at timestamptz not null,
    primary key (target_id, source_id),
    constraint computer_grants_self_check check (target_id <> source_id),
    constraint computer_grants_target_fkey foreign key (user_id, target_id)
      references app.computers (user_id, id) on delete cascade,
    constraint computer_grants_source_fkey foreign key (user_id, source_id)
      references app.computers (user_id, id) on delete cascade
  )`,
  sql`create table app.computer_commands (
    id uuid primary key default gen_random_uuid(),
    user_id text not null,
    source_id uuid not null,
    target_id uuid not null,
    status text not null check (status in ('pending','claimed','done','failed','refused','expired')),
    tool text not null check (tool in ('shell','read','write','edit','glob','grep')),
    call_json text null,
    run_budget_ms integer not null,
    created_at timestamptz not null,
    pickup_deadline timestamptz not null,
    claimed_at timestamptz null,
    run_deadline timestamptz null,
    completed_at timestamptz null,
    result_json text null, -- jsonb refuses \\u0000 and lone surrogates, which output may hold
    result_read_at timestamptz null,
    constraint computer_commands_call_check check ((status = 'pending') = (call_json is not null)),
    constraint computer_commands_target_fkey foreign key (user_id, target_id)
      references app.computers (user_id, id) on delete cascade,
    constraint computer_commands_source_fkey foreign key (user_id, source_id)
      references app.computers (user_id, id) on delete cascade
  )`,
  sql`create index computer_commands_open on app.computer_commands (target_id) where status in ('pending','claimed')`,
  sql`create index computer_commands_created on app.computer_commands (created_at)`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
