import { sql, type Transaction } from "kysely";

// new code: the organization skills an agent has off, and the images people send to agents.
const statements = [
  sql`alter table app.personal_agents add column skills_off text[] not null default '{}'`,
  sql`alter table app.agent_turns
    add column image_count smallint not null default 0, -- outlives the images themselves
    add column text_only boolean not null default false -- what the turn's model entry said`,
  sql`create table app.agent_images (
    id text primary key check (id ~ '^fl_[a-f0-9]{32}$'),
    agent_id uuid not null references app.personal_agents(id) on delete cascade,
    share_id uuid null references app.agent_shares(id) on delete cascade, -- null = the owner's thread
    turn_id uuid null references app.agent_turns(id) on delete cascade, -- null = not sent yet
    idx smallint null check (idx between 0 and 3),
    name text not null check (char_length(name) between 1 and 255),
    media_type text not null check (media_type in ('image/png','image/jpeg','image/gif','image/webp')),
    size integer not null check (size between 1 and 5242880),
    data bytea not null,
    created_at timestamptz not null default now(),
    check ((turn_id is null) = (idx is null)),
    check (octet_length(data) = size),
    unique (turn_id, idx)
  )`,
  sql`create index agent_images_thread on app.agent_images (coalesce(share_id, agent_id), created_at)`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
