import { sql, type Transaction } from "kysely";

export async function up(trx: Transaction<unknown>): Promise<void> {
  await sql`create schema if not exists app`.execute(trx);
  await sql`
    create table app.users (
      id text primary key,
      ba_user_id text unique,
      email text not null,
      name text,
      is_admin boolean not null default false,
      status text not null default 'active'
        check (status in ('active','disabled','removed')),
      last_login_at timestamptz,
      synced_at timestamptz not null default now(),
      created_at timestamptz not null default now()
    )`.execute(trx);
  await sql`
    create table app.groups (
      name text primary key,
      pocket_id text unique,
      friendly_name text not null,
      synced_at timestamptz not null default now()
    )`.execute(trx);
  await sql`
    create table app.user_groups (
      user_id text not null references app.users(id) on delete cascade,
      group_name text not null references app.groups(name) on delete cascade,
      primary key (user_id, group_name)
    )`.execute(trx);
  await sql`create index on app.user_groups (group_name)`.execute(trx);
  await sql`
    create table app.orgs (
      id text primary key,
      slug text not null unique,
      name text not null,
      created_at timestamptz not null default now()
    )`.execute(trx);
  await sql`
    create table app.memberships (
      user_id text references app.users(id) on delete cascade,
      org_id text references app.orgs(id) on delete cascade,
      role text not null check (role in ('owner','admin','member')),
      created_at timestamptz not null default now(),
      primary key (user_id, org_id)
    )`.execute(trx);
}
