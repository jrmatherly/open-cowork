import { sql, type Transaction } from "kysely";

// new code: C2 personal agents (spec D40-D43). A partial unique index keeps one running turn per agent across replicas.
export async function up(trx: Transaction<unknown>): Promise<void> {
  await sql`create table app.personal_agents (
    id uuid primary key default gen_random_uuid(),
    org_id text not null references app.orgs(id),
    user_id text not null references app.users(id) on delete cascade,
    name text not null constraint personal_agents_name_check check (char_length(name) between 1 and 120),
    brief text not null constraint personal_agents_brief_check check (char_length(brief) between 1 and 20000),
    tool_policy jsonb not null default '{"connections":{},"tools":{}}',
    monthly_budget_micros bigint null,
    idempotency_key text null,
    archived_at timestamptz null,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    constraint personal_agents_idempotency unique (user_id, idempotency_key)
  )`.execute(trx);
  await sql`create table app.agent_turns (
    id uuid primary key default gen_random_uuid(),
    agent_id uuid not null references app.personal_agents(id) on delete cascade,
    client_message_id text not null,
    message text not null,
    status text not null default 'running'
      constraint agent_turns_status_check check (status in ('running','succeeded','failed')),
    reply text null,
    parts jsonb null,
    error text null,
    -- No foreign key: dead tokens are pruned after a week.
    token_id uuid null,
    created_at timestamptz not null default now(),
    finished_at timestamptz null,
    constraint agent_turns_client_message unique (agent_id, client_message_id)
  )`.execute(trx);
  await sql`create unique index agent_turns_one_running on app.agent_turns (agent_id) where status = 'running'`.execute(
    trx,
  );
  await sql`create table app.agent_requests (
    id uuid primary key default gen_random_uuid(),
    agent_id uuid not null references app.personal_agents(id) on delete cascade,
    turn_id uuid not null references app.agent_turns(id) on delete cascade,
    call_id text not null,
    summary text not null,
    change jsonb not null,
    status text not null default 'pending'
      constraint agent_requests_status_check check (status in ('pending','approved','denied')),
    decided_by text null references app.users(id),
    decided_at timestamptz null,
    created_at timestamptz not null default now(),
    constraint agent_requests_call unique (turn_id, call_id)
  )`.execute(trx);
  await sql`create index agent_requests_agent on app.agent_requests (agent_id, created_at)`.execute(
    trx,
  );
  await sql`alter table app.automations add column agent_id uuid null references app.personal_agents(id)`.execute(
    trx,
  );
  await sql`create index automations_agent on app.automations (agent_id) where agent_id is not null`.execute(
    trx,
  );
}
