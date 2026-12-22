import * as oauth from "oauth4webapi";
import { ADAPTERS, isParseError, type TokenSet } from "./adapters.js";
import type { ProviderId, ProviderRow } from "./providers.js";

export type { TokenSet };
/** `status` is null when no answer came or nothing was sent. */
export type RefreshResult =
  | { ok: true; tokens: TokenSet }
  | { ok: false; dead: boolean; error: string; status: number | null };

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
  if (p.client === null)
    return { ok: false, dead: false, error: "no_client", status: null };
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
      status: null,
    };
  }
  const parsed = ADAPTERS[p.id].parseToken(res.status, res.body, {
    provider: p,
    now,
  });
  if (isParseError(parsed)) return { ok: false, ...parsed, status: res.status };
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

export type StoredTokens = {
  access: string;
  refresh: string | null;
  accessExpiresAt: Date | null;
};

/** The stored access token, refreshed first when it has expired. A null `token`: the refresh failed, so there is nothing live to send. */
async function liveAccess(
  p: ProviderRow,
  tokens: StoredTokens,
  fetchImpl: typeof fetch,
): Promise<
  { token: string | null } & Partial<
    Pick<RevokeResult, "rotated" | "refreshFailed">
  >
> {
  if (
    tokens.accessExpiresAt === null ||
    tokens.accessExpiresAt.getTime() > Date.now() ||
    tokens.refresh === null
  )
    return { token: tokens.access };
  const r = await refresh(p, tokens.refresh, fetchImpl);
  if (r.ok) return { token: r.tokens.accessToken, rotated: r.tokens };
  // The caller has checked that there is a client, so a null status means the request got no answer.
  const unanswered =
    r.status === null || r.status >= 500 || r.error === "invalid_response";
  return {
    token: null,
    refreshFailed: r.dead ? "dead" : unanswered ? "unanswered" : null,
  };
}

/** Their revoke endpoints need a live access token; the rest take the refresh token when there is one (RFC 7009). */
const REVOKES_WITH_ACCESS: readonly ProviderId[] = [
  "github",
  "slack",
  "dropbox",
  "zoom",
];

export type RevokeResult = {
  /** The revoke's own HTTP status; null when it was not sent or got no answer. */
  status: number | null;
  /** A 2xx answer, for Slack `ok: true` or `token_revoked`, or Google's 400 `invalid_token`. */
  confirmed: boolean;
  /** The pair a refresh before the revoke returned; the stored one may no longer work. */
  rotated: TokenSet | null;
  /** That refresh failed: the grant is `dead`, or its answer was lost and the provider may have rotated the pair. */
  refreshFailed: "dead" | "unanswered" | null;
};

export const NOT_SENT: RevokeResult = {
  status: null,
  confirmed: false,
  rotated: null,
  refreshFailed: null,
};

/** Slack answers a refused revoke with HTTP 200 and ok:false. `token_expired` is not done: the refresh token may still be live. */
function slackRevoked(body: unknown): boolean {
  const { ok, error } = (body ?? {}) as { ok?: unknown; error?: unknown };
  return ok === true || error === "token_revoked";
}

/** Google's 400 for a refresh token it no longer knows: they do not rotate, so no newer one can be live. A dead access token proves nothing. */
const googleForgot = (body: unknown): boolean =>
  (body as { error?: unknown } | null)?.error === "invalid_token";

/** Best effort: never throws. GitHub revokes the whole grant with the app's credentials. */
export async function revokeAtProvider(
  p: ProviderRow,
  tokens: StoredTokens,
  fetchImpl: typeof fetch = fetch,
): Promise<RevokeResult> {
  const result = { ...NOT_SENT };
  try {
    if (p.revokeUrl === null || p.client === null) return result;
    let token: string | null = tokens.refresh ?? tokens.access;
    if (REVOKES_WITH_ACCESS.includes(p.id)) {
      const { token: live, ...refreshed } = await liveAccess(
        p,
        tokens,
        fetchImpl,
      );
      token = live;
      Object.assign(result, refreshed);
    }
    if (token === null) return result;
    // Started after the refresh, which has its own limit: a slow one must not use up the revoke's time.
    const signal = AbortSignal.timeout(PROVIDER_TIMEOUT_MS);
    let res: Response;
    if (p.id === "github") {
      // DELETE .../grant removes every token of the user's authorization, so a reconnect finished while
      // this call runs dies too and heals at next use as reconnect_required; kept because offboarding needs it.
      const basic = Buffer.from(`${p.client.id}:${p.client.secret}`).toString(
        "base64",
      );
      res = await fetchImpl(
        p.revokeUrl.replace("{client_id}", encodeURIComponent(p.client.id)),
        {
          method: "DELETE",
          headers: {
            authorization: `Basic ${basic}`,
            accept: "application/vnd.github+json",
            "content-type": "application/json",
          },
          body: JSON.stringify({ access_token: token }),
          signal,
        },
      );
    } else if (p.id === "slack" || p.id === "dropbox") {
      res = await fetchImpl(p.revokeUrl, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        signal,
      });
    } else {
      res = await oauth.revocationRequest(
        authServer(p),
        { client_id: p.client.id },
        clientAuth(p),
        token,
        { [oauth.customFetch]: fetchImpl, signal },
      );
    }
    result.status = res.status;
    if (p.id === "slack")
      result.confirmed = res.ok && slackRevoked(await res.json());
    else if (p.id === "google" && res.status === 400 && tokens.refresh !== null)
      result.confirmed = googleForgot(await res.json());
    else result.confirmed = res.ok;
  } catch {
    // Best effort: `confirmed` stays false.
  }
  return result;
}
