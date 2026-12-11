import { sql, type Transaction } from "kysely";

// P7: the workspace's current workload token, and the two openwork-server tokens generated once at create and re-sent on every Secret apply.
const statements = [
  sql`alter table app.workspaces
    add column mcp_token_id uuid references app.mcp_tokens(id) on delete set null,
    add column token_expires_at timestamptz,
    add column openwork_token_enc bytea,
    add column openwork_token_nonce bytea check (octet_length(openwork_token_nonce) = 12),
    add column host_token_enc bytea,
    add column host_token_nonce bytea check (octet_length(host_token_nonce) = 12),
    add column token_key_id text check (token_key_id ~ '^k[0-9]{1,4}$'),
    add constraint workspaces_tokens_check check (
      num_nulls(openwork_token_enc, openwork_token_nonce, host_token_enc, host_token_nonce, token_key_id) in (0, 5)
    )`,
];

export async function up(trx: Transaction<unknown>): Promise<void> {
  for (const s of statements) await s.execute(trx);
}
