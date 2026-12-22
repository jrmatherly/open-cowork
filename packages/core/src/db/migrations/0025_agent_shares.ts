import { sql, type Transaction } from "kysely";

// new code: agent sharing. A share row's id is that person's thread id.
const statements = [
  sql`create table app.agent_shares (
    id uuid primary key default gen_random_uuid(),
    agent_id uuid not null references app.personal_agents(id) on delete cascade,
    user_id text not null references app.users(id) on delete cascade,
    role text not null constraint agent_shares_role_check check (role in ('manager','collaborator')),
    created_at timestamptz not null default now(),
    removed_at timestamptz null,
    constraint agent_shares_person unique (agent_id, user_id)
  )`,
  sql`create index agent_shares_user on app.agent_shares (user_id) where removed_at is null`,
  // null share_id = the owner's thread, so every existing turn is already right.
  sql`alter table app.agent_turns
    add column share_id uuid null references app.agent_shares(id) on delete cascade,
    -- Set for a Run now. No foreign key: a deleted routine must fail the turn, not turn it into a plain message.
    add column routine_id uuid null,
    drop constraint agent_turns_client_message`,
  sql`create unique index agent_turns_client_message
    on app.agent_turns (coalesce(share_id, agent_id), client_message_id)`,
  sql`drop index app.agent_turns_one_running`,
  sql`create unique index agent_turns_one_running
    on app.agent_turns (coalesce(share_id, agent_id)) where status = 'running'`,
  sql`alter table app.agent_requests
    alter column turn_id drop not null,
    alter column call_id drop not null,
    -- null = the agent asked, in the owner's own chat.
    add column requested_by text null references app.users(id) on delete cascade,
    -- true until the person whose chat it came from says yes; the owner never sees such a row.
    add column awaiting_requester boolean not null default false,
    add constraint agent_requests_source_check check (turn_id is not null or requested_by is not null)`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
