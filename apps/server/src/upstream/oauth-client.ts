import * as oauth from "oauth4webapi";
import { ADAPTERS, isParseError, type TokenSet } from "./adapters.js";
import type { ProviderRow } from "./providers.js";

export type { TokenSet };
export type RefreshResult =
  | { ok: true; tokens: TokenSet }
  | { ok: false; dead: boolean; error: string };

type Opts = { now?: Date; timeoutMs?: number };

const PROVIDER_TIMEOUT_MS = 10_000;

function client(p: ProviderRow): { id: string; secret: string } {
  if (p.client === null)
    throw new Error(`upstream provider ${p.id} has no client`);
  return p.client;
}

/** oauth4webapi's view of the provider. GitHub and Slack publish no issuer, so their authorize origin stands in. */
function authServer(p: ProviderRow): oauth.AuthorizationServer {
  return {
    issuer:
      p.issuer ??
      new URL(p.authorizeUrl ?? p.tokenUrl ?? "https://invalid.").origin,
    ...(p.authorizeUrl !== null && { authorization_endpoint: p.authorizeUrl }),
    ...(p.tokenUrl !== null && { token_endpoint: p.tokenUrl }),
    ...(p.revokeUrl !== null && { revocation_endpoint: p.revokeUrl }),
  };
}

const clientAuth = (p: ProviderRow) =>
  p.tokenAuthMethod === "client_secret_basic"
    ? oauth.ClientSecretBasic(client(p).secret)
    : oauth.ClientSecretPost(client(p).secret);

/** RFC 8707: every DCR provider gets the MCP resource on authorize, code exchange and refresh. */
const resourceOf = (p: ProviderRow): string | null =>
  p.kind === "mcp_dcr" && p.mcpResourceUrl !== null
    ? (p.mcpResourceUrl.split("?")[0] ?? null)
    : null;

// Slack documents comma-separated scopes.
const scopeSeparator = (p: ProviderRow) => (p.id === "slack" ? "," : " ");

export function buildAuthorizeUrl(
  p: ProviderRow,
  input: { state: string; codeChallenge: string | null; redirectUri: string },
): URL {
  if (p.authorizeUrl === null)
    throw new Error(`upstream provider ${p.id} is not registered`);
  const url = new URL(p.authorizeUrl);
  const q = url.searchParams;
  q.set("response_type", "code");
  q.set("client_id", client(p).id);
  q.set("redirect_uri", input.redirectUri);
  q.set("state", input.state);
  if (p.scopes.length > 0) q.set("scope", p.scopes.join(scopeSeparator(p)));
  if (input.codeChallenge !== null && p.pkce) {
    q.set("code_challenge", input.codeChallenge);
    q.set("code_challenge_method", "S256");
  }
  const resource = resourceOf(p);
  if (resource !== null) q.set("resource", resource);
  for (const [k, v] of Object.entries(p.extraAuthParams)) q.set(k, v);
  return url;
}

/** Checks `state`, and `iss` when the callback carries one (RFC 9207); an error response returns its code. */
export function validateCallback(
  p: ProviderRow,
  params: URLSearchParams,
  expectedState: string,
): { ok: true; code: string } | { ok: false; error: string } {
  try {
    const valid = oauth.validateAuthResponse(
      authServer(p),
      { client_id: client(p).id },
      params,
      expectedState,
    );
    const code = valid.get("code");
    return code === null
      ? { ok: false, error: "invalid_callback" }
      : { ok: true, code };
  } catch (e) {
    if (e instanceof oauth.AuthorizationResponseError)
      return { ok: false, error: e.error };
    return { ok: false, error: "invalid_callback" };
  }
}

async function tokenRequest(
  p: ProviderRow,
  grantType: string,
  params: Record<string, string>,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<{ status: number; body: unknown }> {
  const resource = resourceOf(p);
  const response = await oauth.genericTokenEndpointRequest(
    authServer(p),
    { client_id: client(p).id },
    clientAuth(p),
    grantType,
    { ...params, ...(resource !== null && { resource }) },
    {
      [oauth.customFetch]: fetchImpl,
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "application/json" },
    },
  );
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text === "" ? null : JSON.parse(text);
  } catch {
    body = Object.fromEntries(new URLSearchParams(text));
  }
  return { status: response.status, body };
}

export async function exchangeCode(
  p: ProviderRow,
  input: { code: string; codeVerifier: string | null; redirectUri: string },
  fetchImpl: typeof fetch = fetch,
  opts: Opts = {},
): Promise<TokenSet> {
  const { status, body } = await tokenRequest(
    p,
    "authorization_code",
    {
      code: input.code,
      redirect_uri: input.redirectUri,
      ...(input.codeVerifier !== null && { code_verifier: input.codeVerifier }),
    },
    fetchImpl,
    opts.timeoutMs ?? PROVIDER_TIMEOUT_MS,
  );
  const parsed = ADAPTERS[p.id].parseToken(status, body, {
    provider: p,
    now: opts.now ?? new Date(),
  });
  // Never the body: it may hold a token.
  if (isParseError(parsed))
    throw new Error(`token exchange failed: ${parsed.error}`);
  return parsed;
}

/** One refresh. A response without a refresh token keeps the old one (Google). A timeout is transient. */
export async function refresh(
  p: ProviderRow,
  refreshToken: string,
  fetchImpl: typeof fetch = fetch,
  opts: Opts = {},
): Promise<RefreshResult> {
  const now = opts.now ?? new Date();
  let res: { status: number; body: unknown };
  try {
    res = await tokenRequest(
      p,
      "refresh_token",
      { refresh_token: refreshToken },
      fetchImpl,
      opts.timeoutMs ?? PROVIDER_TIMEOUT_MS,
    );
  } catch (e) {
    const timeout =
      e instanceof Error &&
      (e.name === "TimeoutError" || e.name === "AbortError");
    return {
      ok: false,
      dead: false,
      error: timeout ? "timeout" : "network_error",
    };
  }
  const parsed = ADAPTERS[p.id].parseToken(res.status, res.body, {
    provider: p,
    now,
  });
  if (isParseError(parsed)) return { ok: false, ...parsed };
  if (parsed.refreshToken !== null) return { ok: true, tokens: parsed };
  return {
    ok: true,
    tokens: {
      ...parsed,
      refreshToken,
      refreshExpiresAt:
        p.refreshWindowDays === null
          ? null
          : new Date(now.getTime() + p.refreshWindowDays * 86_400_000),
    },
  };
}

/** Best effort: never throws. GitHub revokes the whole grant with the app's credentials. */
export async function revokeAtProvider(
  p: ProviderRow,
  tokens: {
    access: string;
    refresh: string | null;
    accessExpiresAt: Date | null;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  try {
    const signal = AbortSignal.timeout(PROVIDER_TIMEOUT_MS);
    if (p.revokeUrl === null || p.client === null) return;
    if (p.id === "github") {
      // DELETE .../grant removes every token of the user's authorization, so a reconnect finished during this
      // post-commit revoke dies too and heals at next use as reconnect_required; kept because offboarding needs it.
      let access = tokens.access;
      // GitHub's grant endpoint needs a live token.
      if (
        tokens.accessExpiresAt !== null &&
        tokens.accessExpiresAt.getTime() <= Date.now() &&
        tokens.refresh !== null
      ) {
        const r = await refresh(p, tokens.refresh, fetchImpl);
        if (!r.ok) return;
        access = r.tokens.accessToken;
      }
      const basic = Buffer.from(`${p.client.id}:${p.client.secret}`).toString(
        "base64",
      );
      await fetchImpl(
        p.revokeUrl.replace("{client_id}", encodeURIComponent(p.client.id)),
        {
          method: "DELETE",
          headers: {
            authorization: `Basic ${basic}`,
            accept: "application/vnd.github+json",
            "content-type": "application/json",
          },
          body: JSON.stringify({ access_token: access }),
          signal,
        },
      );
      return;
    }
    if (p.id === "slack") {
      await fetchImpl(p.revokeUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${tokens.access}` },
        signal,
      });
      return;
    }
    await oauth.revocationRequest(
      authServer(p),
      { client_id: p.client.id },
      clientAuth(p),
      tokens.refresh ?? tokens.access,
      { [oauth.customFetch]: fetchImpl, signal },
    );
  } catch {
    // Best effort: the row is removed either way.
  }
}
