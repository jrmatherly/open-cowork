import { sql, type Transaction } from "kysely";

export async function up(trx: Transaction<unknown>): Promise<void> {
  await sql`
    create table app.mcp_tokens (
      id uuid primary key default gen_random_uuid(),
      sha256 bytea not null unique,
      user_id text not null references app.users(id) on delete cascade,
      client_kind text not null
        check (client_kind in ('desktop','cli','workspace','automation')),
      client_id text not null,
      subject_ref text,
      scopes text[] not null default '{}',
      created_at timestamptz not null default now(),
      expires_at timestamptz not null,
      revoked_at timestamptz,
      last_used_at timestamptz
    )`.execute(trx);
  await sql`
    create index on app.mcp_tokens (user_id)
    where revoked_at is null`.execute(trx);
  await sql`
    create table app.mcp_backends (
      id text primary key,
      kind text not null check (kind in ('entry','server','remote')),
      cr_name text not null,
      title text not null,
      description text not null default '',
      destructive_default boolean not null default false,
      synced_at timestamptz not null default now()
    )`.execute(trx);
  await sql`
    create table app.mcp_grants (
      id uuid primary key default gen_random_uuid(),
      subject_type text not null check (subject_type in ('user','group','all')),
      subject text constraint mcp_grants_subject_check
        check ((subject_type = 'all') = (subject is null)),
      backend text not null,
      tool text,
      effect text not null check (effect in ('permit','forbid')),
      actions text[] not null default '{}',
      conditions jsonb not null default '{}',
      created_by text not null,
      created_at timestamptz not null default now()
    )`.execute(trx);
  await sql`
    create table app.mcp_policy_versions (
      version int generated always as identity primary key,
      cedar_text text not null,
      sha256 bytea not null,
      status text not null check (status in
        ('draft','pending','applied','invalid','unknown','rolled_back','superseded')),
      error text,
      created_by text not null,
      created_at timestamptz not null default now(),
      applied_at timestamptz
    )`.execute(trx);
  await sql`
    create table app.upstream_connections (
      id uuid primary key default gen_random_uuid(),
      user_id text not null references app.users(id) on delete cascade,
      provider text not null,
      status text not null
        check (status in ('connected','reconnect_required','revoked')),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (user_id, provider)
    )`.execute(trx);
}
