// Copied from AI-OS-MultiUser packages/core/src/db/migrations/0004_audit_log.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { sql, type Transaction } from "kysely";

const statements = [
  // new code: org config versions are ours, not AI-OS's.
  sql`
    create table app.org_config_versions (
      version int generated always as identity primary key,
      org_id text not null references app.orgs(id),
      config jsonb not null,
      published boolean not null default false,
      published_by text,
      published_at timestamptz,
      created_by text not null,
      created_at timestamptz not null default now()
    )`,
  sql`
    create unique index org_config_versions_one_published
    on app.org_config_versions (org_id) where published`,
  // new code: our column shape; AI-OS has at, type, actor_id, subject_id, data.
  // Each row's hash covers the previous row's, so an edit made around the application shows.
  sql`
    create table app.audit_log (
      seq bigint primary key,
      ts timestamptz not null,
      actor_sub text,
      actor_kind text not null check (actor_kind in ('user','system','bot')),
      action text not null,
      target_type text,
      target_id text,
      before jsonb,
      after jsonb,
      ip inet,
      result text not null check (result in ('ok','denied','error')),
      prev_hash bytea not null,
      hash bytea not null
    )`,
  // new code: invoker rights; AI-OS needs security definer to see past its read policy, and we have no RLS.
  sql`
    create function app.audit_head() returns table (seq bigint, hash bytea)
    language sql stable set search_path = ''
    as $$ select a.seq, a.hash from app.audit_log a order by a.seq desc limit 1 $$`,
  // A row takes the next seq after the head (1 on an empty log) and the head's
  // hash, so no insert can leave a head the next append cannot follow.
  // The zero bytes are GENESIS in audit.ts.
  sql`
    create function app.audit_chains() returns trigger
    language plpgsql security invoker set search_path = ''
    as $$ declare
      head_seq bigint;
      head_hash bytea;
    begin
      select h.seq, h.hash into head_seq, head_hash from app.audit_head() h;
      if new.seq is distinct from coalesce(head_seq, 0) + 1
        or new.prev_hash is distinct from
          coalesce(head_hash, decode(repeat('00', 32), 'hex')) then
        raise exception 'An audit row must chain onto the head of the log';
      end if;
      return new;
    end $$`,
  sql`
    create trigger audit_chains before insert on app.audit_log
    for each row execute function app.audit_chains()`,
  // new code: AI-OS gets append-only from RLS and select/insert-only grants. We run one
  // database role, so a trigger does it. Statement-level, so it fires on an empty table and on truncate.
  sql`
    create function app.audit_append_only() returns trigger
    language plpgsql set search_path = ''
    as $$ begin
      raise exception 'audit_log is append-only';
    end $$`,
  sql`
    create trigger audit_append_only
    before update or delete or truncate on app.audit_log
    for each statement execute function app.audit_append_only()`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
