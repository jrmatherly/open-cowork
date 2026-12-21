import { type Db, type Keyring, seal } from "@open-cowork/core";
import * as oauth from "oauth4webapi";
import { dcrSecretAad, type ProviderRow } from "./providers.js";

const TIMEOUT_MS = 10_000;

type Registration = {
  as: oauth.AuthorizationServer;
  method: "client_secret_post" | "client_secret_basic";
  clientId: string;
  clientSecret: string;
};

/**
 * Registers open-cowork with a DCR provider's authorization server and stores nothing:
 * the MCP server's protected-resource metadata names the AS, whose RFC 8414
 * metadata (path inserted) gives the endpoints and the registration URL.
 */
export async function discoverAndRegister(
  p: ProviderRow,
  fetchImpl: typeof fetch,
  redirectUri: string,
): Promise<Registration> {
  if (p.kind !== "mcp_dcr" || p.mcpResourceUrl === null) {
    throw new Error(`upstream provider ${p.id} does not use DCR`);
  }
  const http = {
    [oauth.customFetch]: fetchImpl,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  };
  const resource = new URL(p.mcpResourceUrl.split("?")[0] ?? p.mcpResourceUrl);
  const rs = await oauth.processResourceDiscoveryResponse(
    resource,
    await oauth.resourceDiscoveryRequest(resource, http),
  );
  const issuer = rs.authorization_servers?.[0];
  if (issuer === undefined)
    throw new Error(
      `${p.id}: no authorization server in the resource metadata`,
    );
  const as = await oauth.processDiscoveryResponse(
    new URL(issuer),
    await oauth.discoveryRequest(new URL(issuer), {
      ...http,
      algorithm: "oauth2",
    }),
  );
  const supported = as.token_endpoint_auth_methods_supported ?? [
    "client_secret_basic",
  ];
  const method =
    (["client_secret_post", "client_secret_basic"] as const).find((m) =>
      supported.includes(m),
    ) ?? "client_secret_basic";
  const registered = await oauth.processDynamicClientRegistrationResponse(
    await oauth.dynamicClientRegistrationRequest(
      as,
      {
        client_name: "Open CoWork",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: method,
      },
      http,
    ),
  );
  const secret = registered.client_secret;
  if (typeof secret !== "string")
    throw new Error(`${p.id}: registration returned no client secret`);
  return {
    as,
    method,
    clientId: registered.client_id,
    clientSecret: secret,
  };
}

/** The provider fields a registration fills in. */
export const registeredFields = (r: Registration) => ({
  authorizeUrl: r.as.authorization_endpoint ?? null,
  tokenUrl: r.as.token_endpoint ?? null,
  revokeUrl: r.as.revocation_endpoint ?? null,
  issuer: r.as.issuer,
  tokenAuthMethod: r.method,
  client: { id: r.clientId, secret: r.clientSecret },
});

/**
 * Registers a DCR provider once and stores its endpoints and sealed client.
 * Re-registering (`force`) orphans every user's grant; the caller handles that.
 */
export async function registerDcrClient(
  db: Db,
  keyring: Keyring,
  p: ProviderRow,
  fetchImpl: typeof fetch = fetch,
  opts: { force?: boolean } = {},
): Promise<ProviderRow> {
  if (p.client !== null && opts.force !== true) return p;
  const fields = registeredFields(
    await discoverAndRegister(p, fetchImpl, p.redirectUri),
  );
  const sealed = await seal(
    keyring,
    Buffer.from(fields.client.secret, "utf8"),
    dcrSecretAad(p.id),
  );
  const now = new Date();
  await db.kysely
    .updateTable("app.upstream_providers")
    .set({
      authorize_url: fields.authorizeUrl,
      token_url: fields.tokenUrl,
      revoke_url: fields.revokeUrl,
      issuer: fields.issuer,
      token_auth_method: fields.tokenAuthMethod,
      dcr_client_id: fields.client.id,
      dcr_client_secret_enc: sealed.ciphertext,
      dcr_client_secret_nonce: sealed.nonce,
      dcr_client_secret_key_id: sealed.keyId,
      dcr_registered_at: now,
      updated_at: now,
    })
    .where("id", "=", p.id)
    .execute();
  return { ...p, ...fields, dcrRegisteredAt: now };
}
