import { sql, type Transaction } from "kysely";

export async function up(trx: Transaction<unknown>): Promise<void> {
  await sql`
    create table app.workspaces (
      user_id text primary key references app.users(id) on delete cascade,
      slug text not null unique check (slug ~ '^[a-z0-9-]{1,40}$'),
      sandbox_name text not null unique,
      mode text not null
        check (mode in ('creating','running','suspended','deleting')),
      idle_minutes int not null default 30
        check (idle_minutes between 5 and 1440),
      last_active_at timestamptz,
      created_at timestamptz not null default now()
    )`.execute(trx);
  await sql`
    create table app.automations (
      id uuid primary key default gen_random_uuid(),
      user_id text not null references app.users(id) on delete cascade,
      name text not null,
      cron text not null,
      tz text not null default 'UTC',
      prompt text not null,
      model text not null,
      mcp_scope text[] not null default '{}',
      enabled boolean not null default true,
      cronjob_name text not null unique,
      active_deadline_seconds int not null default 1800,
      last_run_at timestamptz,
      last_status text,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`.execute(trx);
}
