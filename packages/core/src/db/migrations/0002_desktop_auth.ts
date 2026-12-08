import { sql, type Transaction } from "kysely";

export async function up(trx: Transaction<unknown>): Promise<void> {
  await sql`
    create table app.sessions_desktop (
      id uuid primary key default gen_random_uuid(),
      sha256 bytea not null unique check (octet_length(sha256) = 32),
      user_id text not null references app.users(id) on delete cascade,
      org_id text references app.orgs(id) on delete set null,
      via text not null check (via in ('handoff','device')),
      created_at timestamptz not null default now(),
      last_used_at timestamptz not null default now(),
      expires_at timestamptz not null,
      revoked_at timestamptz,
      user_agent text
    )`.execute(trx);
  await sql`
    create index on app.sessions_desktop (user_id)
    where revoked_at is null`.execute(trx);
  await sql`
    create table app.handoff_grants (
      sha256 bytea primary key check (octet_length(sha256) = 32),
      user_id text not null references app.users(id) on delete cascade,
      org_id text not null references app.orgs(id),
      desktop_scheme text not null
        check (desktop_scheme in ('openwork','openwork-dev')),
      created_at timestamptz not null default now(),
      expires_at timestamptz not null,
      used_at timestamptz
    )`.execute(trx);
  await sql`
    create table app.device_codes (
      id uuid primary key default gen_random_uuid(),
      device_sha256 bytea not null unique
        check (octet_length(device_sha256) = 32),
      user_code text not null unique check (user_code ~ '^[A-Z0-9]{8}$'),
      client_id text not null,
      status text not null default 'pending'
        check (status in ('pending','approved','denied','consumed')),
      user_id text references app.users(id) on delete cascade,
      org_id text references app.orgs(id),
      interval_seconds int not null default 5,
      last_polled_at timestamptz,
      created_at timestamptz not null default now(),
      expires_at timestamptz not null
    )`.execute(trx);
}
