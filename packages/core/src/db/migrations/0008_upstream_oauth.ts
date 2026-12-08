import { sql, type Transaction } from "kysely";

// Each sealed value is ciphertext beside a 12-byte nonce and the keyring id; a pair is null together.
const statements = [
  sql`
    create table app.upstream_providers (
      id text primary key,
      display_name text not null,
      kind text not null check (kind in ('static','mcp_dcr')),
      mcp_resource_url text,
      display_url text not null,
      vmcp_backends text[] not null,
      authorize_url text,
      token_url text,
      revoke_url text,
      issuer text,
      dcr_client_id text,
      dcr_client_secret_enc bytea,
      dcr_client_secret_nonce bytea
        check (octet_length(dcr_client_secret_nonce) = 12),
      dcr_client_secret_key_id text
        check (dcr_client_secret_key_id ~ '^k[0-9]{1,4}$'),
      dcr_registered_at timestamptz,
      scopes text[] not null,
      extra_auth_params jsonb not null default '{}',
      token_auth_method text not null,
      pkce boolean not null default true,
      refresh_window_days int,
      refresh_max_days int,
      allow_automations_default boolean not null default false,
      enabled boolean not null default false,
      updated_at timestamptz not null default now(),
      check ((dcr_client_secret_enc is null) = (dcr_client_secret_nonce is null)
        and (dcr_client_secret_enc is null) = (dcr_client_secret_key_id is null))
    )`,
  // Nothing wrote upstream_connections before this, so not-null columns need no default or backfill.
  sql`
    alter table app.upstream_connections
      add column external_account_id text,
      add column external_account_label text,
      add column granted_scopes text[] not null default '{}',
      add column access_token_enc bytea,
      add column access_token_nonce bytea
        check (octet_length(access_token_nonce) = 12),
      add column access_expires_at timestamptz,
      add column refresh_token_enc bytea,
      add column refresh_token_nonce bytea
        check (octet_length(refresh_token_nonce) = 12),
      add column refresh_expires_at timestamptz,
      add column key_id text not null check (key_id ~ '^k[0-9]{1,4}$'),
      add column allow_automations boolean not null default false,
      add column connected_at timestamptz not null,
      add column last_refreshed_at timestamptz,
      add column last_used_at timestamptz,
      add column last_error text,
      add column version int not null default 0,
      add constraint upstream_connections_access_pair
        check ((access_token_enc is null) = (access_token_nonce is null)),
      add constraint upstream_connections_refresh_pair
        check ((refresh_token_enc is null) = (refresh_token_nonce is null)),
      add constraint upstream_connections_provider_fkey
        foreign key (provider) references app.upstream_providers(id)`,
  // The ticket row exists before the OAuth state does, so the ticket is the key.
  sql`
    create table app.upstream_connect_states (
      id uuid primary key,
      start_ticket_sha256 bytea not null unique,
      state_sha256 bytea unique,
      user_id text not null references app.users(id) on delete cascade,
      provider text not null references app.upstream_providers(id),
      pkce_verifier_enc bytea,
      pkce_verifier_nonce bytea check (octet_length(pkce_verifier_nonce) = 12),
      pkce_verifier_key_id text check (pkce_verifier_key_id ~ '^k[0-9]{1,4}$'),
      redirect_uri text not null,
      created_at timestamptz not null default now(),
      expires_at timestamptz not null,
      ticket_used_at timestamptz,
      consumed_at timestamptz,
      check ((pkce_verifier_enc is null) = (pkce_verifier_nonce is null)
        and (pkce_verifier_enc is null) = (pkce_verifier_key_id is null))
    )`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
