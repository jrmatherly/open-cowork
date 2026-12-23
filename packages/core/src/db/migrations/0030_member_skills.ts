import { sql, type Transaction } from "kysely";

// new code: members' private skills, and their requests to share one (D84-D86).
const statements = [
  sql`create table app.member_skills (
    id text primary key check (id ~ '^plg_[a-f0-9]{32}$'),
    object_id text not null unique check (object_id ~ '^cob_[a-f0-9]{32}$'),
    owner_id text not null references app.users(id) on delete cascade,
    name text not null check (name ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(name) <= 64),
    title text not null check (char_length(title) between 1 and 1024),
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    listed_at timestamptz not null default now(), -- the last create or restore
    archived_at timestamptz null
  )`,
  sql`create unique index member_skills_owner_name on app.member_skills (owner_id, name) where archived_at is null`,
  sql`create table app.member_skill_versions (
    id uuid primary key,
    seq int generated always as identity, -- the newest version; two saves can share a created_at
    skill_id text not null references app.member_skills(id) on delete cascade,
    markdown text not null,
    description text not null check (char_length(description) <= 1024),
    sha256 text not null check (sha256 ~ '^[a-f0-9]{64}$'),
    size integer not null check (size between 1 and 65536),
    created_at timestamptz not null default now(),
    check (octet_length(markdown) = size),
    unique (skill_id, id)
  )`,
  sql`create index member_skill_versions_newest on app.member_skill_versions (skill_id, seq desc)`,
  sql`create table app.skill_share_requests (
    id uuid primary key,
    skill_id text not null references app.member_skills(id) on delete cascade,
    version_id uuid not null,
    reason text null check (char_length(reason) <= 2000),
    status text not null check (status in ('pending', 'approved', 'denied', 'withdrawn')),
    created_at timestamptz not null default now(),
    reviewed_by text null references app.users(id) on delete set null,
    reviewed_at timestamptz null,
    foreign key (skill_id, version_id) references app.member_skill_versions (skill_id, id), -- no cascade: a requested version stays
    constraint skill_share_requests_reviewed check ((status in ('approved', 'denied')) = (reviewed_at is not null))
  )`,
  sql`create unique index skill_share_requests_one_pending on app.skill_share_requests (skill_id) where status = 'pending'`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
