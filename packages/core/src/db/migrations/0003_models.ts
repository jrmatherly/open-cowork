import { sql, type Transaction } from "kysely";

export async function up(trx: Transaction<unknown>): Promise<void> {
  await sql`
    create table app.llm_keys (
      id uuid primary key default gen_random_uuid(),
      user_id text not null references app.users(id) on delete cascade,
      prefix text not null,
      sha256 bytea not null unique,
      ciphertext bytea not null,
      nonce bytea not null check (octet_length(nonce) = 12),
      key_id text not null check (key_id ~ '^k[0-9]{1,4}$'),
      status text not null default 'active'
        check (status in ('active','disabled','revoked')),
      created_at timestamptz not null default now(),
      pushed_at timestamptz,
      revoked_at timestamptz
    )`.execute(trx);
  await sql`
    create unique index llm_keys_one_live on app.llm_keys (user_id)
    where status <> 'revoked'`.execute(trx);
  await sql`
    create table app.model_prices (
      model text not null,
      effective_from timestamptz not null,
      input_per_mtok numeric(12,6) not null,
      output_per_mtok numeric(12,6) not null,
      cache_read_per_mtok numeric(12,6) not null default 0,
      cache_write_per_mtok numeric(12,6) not null default 0,
      primary key (model, effective_from)
    )`.execute(trx);
  await sql`
    create table app.usage_events (
      id bigint generated always as identity primary key,
      ts timestamptz not null,
      user_id text references app.users(id) on delete set null,
      key_id uuid references app.llm_keys(id) on delete set null,
      model text not null,
      provider text not null,
      in_tok bigint not null default 0,
      out_tok bigint not null default 0,
      cache_read_tok bigint not null default 0,
      cache_write_tok bigint not null default 0,
      cost_usd numeric(14,6) not null default 0,
      request_id text unique
    )`.execute(trx);
  await sql`create index on app.usage_events (user_id, ts)`.execute(trx);
  await sql`
    create table app.usage_daily (
      day date not null,
      user_id text not null,
      model text not null,
      requests int not null default 0,
      in_tok bigint not null default 0,
      out_tok bigint not null default 0,
      cache_tok bigint not null default 0,
      cost_usd numeric(14,6) not null default 0,
      primary key (day, user_id, model)
    )`.execute(trx);
  await sql`
    create table app.budgets (
      id uuid primary key default gen_random_uuid(),
      scope text not null check (scope in ('user','group','org')),
      subject text not null,
      period text not null check (period in ('day','week')),
      limit_usd numeric(12,2) not null check (limit_usd >= 0),
      concurrency int check (concurrency > 0),
      action text not null default 'disable' check (action in ('warn','disable')),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (scope, subject, period)
    )`.execute(trx);
}
