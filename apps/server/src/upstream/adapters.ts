import type { ProviderId, ProviderRow } from "./providers.js";

export type TokenSet = {
  accessToken: string;
  accessExpiresAt: Date | null;
  refreshToken: string | null;
  refreshExpiresAt: Date | null;
  scopes: string[];
  account: { id: string | null; label: string | null };
};

export type ParseError = { error: string; dead: boolean };
export type ParseCtx = { provider: ProviderRow; now: Date };

type Adapter = {
  parseToken(
    status: number,
    body: unknown,
    ctx: ParseCtx,
  ): TokenSet | ParseError;
};

const DAY_MS = 86_400_000;

/** The provider refused the grant itself: the user must connect again. Anything else is transient. */
export const DEAD = new Set([
  "invalid_grant",
  // GitHub answers HTTP 200 with this.
  "bad_refresh_token",
  // Slack's ok:false errors.
  "invalid_refresh_token",
  "token_revoked",
  "token_expired",
]);

// Seen from the live vendors, not documented; RFC 6749 gives these codes other meanings, so never in DEAD.
const DEAD_BY_PROVIDER: Partial<
  Record<ProviderId, { status: number; error: string }>
> = {
  zoom: { status: 401, error: "invalid_request" },
  atlassian: { status: 403, error: "unauthorized_client" },
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null =>
  typeof v === "string" && v !== "" ? v : null;
const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

export const isParseError = (r: TokenSet | ParseError): r is ParseError =>
  "error" in r;

/** The claims of an id_token from the token endpoint. Received directly over TLS, so its signature is not checked (OIDC Core 3.1.3.7). */
function idTokenClaims(
  token: string,
  ctx: ParseCtx,
): Record<string, unknown> | ParseError {
  const part = token.split(".")[1];
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(part ?? "", "base64url").toString("utf8"));
  } catch {
    return { error: "id_token_unreadable", dead: false };
  }
  if (!isRecord(claims)) return { error: "id_token_unreadable", dead: false };
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== ctx.provider.issuer) {
    return { error: "id_token_issuer_mismatch", dead: false };
  }
  if (!aud.includes(ctx.provider.client?.id)) {
    return { error: "id_token_audience_mismatch", dead: false };
  }
  return claims;
}

function standard(
  status: number,
  body: unknown,
  ctx: ParseCtx,
  account?: (claims: Record<string, unknown>) => TokenSet["account"],
): TokenSet | ParseError {
  if (isRecord(body) && typeof body.error === "string") {
    const own = DEAD_BY_PROVIDER[ctx.provider.id];
    return {
      error: body.error,
      dead:
        DEAD.has(body.error) ||
        (own?.status === status && own.error === body.error),
    };
  }
  if (status >= 500) return { error: "server_error", dead: false };
  if (status >= 400) return { error: `http_${status}`, dead: false };
  if (!isRecord(body)) return { error: "invalid_response", dead: false };
  const accessToken = str(body.access_token);
  if (accessToken === null) return { error: "invalid_response", dead: false };
  let who: TokenSet["account"] = { id: null, label: null };
  const idToken = str(body.id_token);
  if (account !== undefined && idToken !== null) {
    const claims = idTokenClaims(idToken, ctx);
    if (isParseError(claims as TokenSet | ParseError))
      return claims as ParseError;
    who = account(claims as Record<string, unknown>);
  }
  return tokenSet(body, accessToken, ctx, who);
}

function tokenSet(
  body: Record<string, unknown>,
  accessToken: string,
  { provider, now }: ParseCtx,
  account: TokenSet["account"],
): TokenSet {
  const at = (seconds: number | null) =>
    seconds === null ? null : new Date(now.getTime() + seconds * 1000);
  const refreshToken = str(body.refresh_token);
  // The provider's own refresh lifetime wins; otherwise the catalogue's sliding window.
  const refreshExpiresAt =
    at(num(body.refresh_token_expires_in)) ??
    (refreshToken !== null && provider.refreshWindowDays !== null
      ? new Date(now.getTime() + provider.refreshWindowDays * DAY_MS)
      : null);
  return {
    accessToken,
    accessExpiresAt: at(num(body.expires_in)),
    refreshToken,
    refreshExpiresAt,
    scopes: (str(body.scope) ?? "").split(/[ ,]+/).filter((s) => s !== ""),
    account,
  };
}

/** `oauth.v2.user.access` answers a flat body; `oauth.v2.access`'s `authed_user` wrapper is accepted too. */
const slack: Adapter = {
  parseToken(status, body, ctx) {
    if (!isRecord(body)) {
      return {
        error: status >= 500 ? "server_error" : "invalid_response",
        dead: false,
      };
    }
    if (body.ok === false) {
      const error = str(body.error) ?? "unknown_error";
      return { error, dead: DEAD.has(error) };
    }
    const user = isRecord(body.authed_user) ? body.authed_user : body;
    const accessToken = str(user.access_token);
    if (accessToken === null) return { error: "invalid_response", dead: false };
    const team = isRecord(body.team) ? body.team : {};
    return tokenSet(user, accessToken, ctx, {
      id: str(user.user_id) ?? str(user.id),
      label: str(team.name),
    });
  },
};

const plain: Adapter = { parseToken: (s, b, c) => standard(s, b, c) };

/** Asana names the user in the token body's `data`, not in an id_token. */
const asana: Adapter = {
  parseToken(status, body, ctx) {
    const parsed = standard(status, body, ctx);
    if (isParseError(parsed) || !isRecord(body) || !isRecord(body.data))
      return parsed;
    return {
      ...parsed,
      account: { id: str(body.data.gid), label: str(body.data.email) },
    };
  },
};

export const ADAPTERS: Record<ProviderId, Adapter> = {
  github: plain,
  google: {
    parseToken: (s, b, c) =>
      standard(s, b, c, (claims) => ({
        id: str(claims.sub),
        label: str(claims.email),
      })),
  },
  // `oid` is stable across apps in the tenant; `sub` is pairwise per app.
  microsoft: {
    parseToken: (s, b, c) =>
      standard(s, b, c, (claims) => ({
        id: str(claims.oid),
        label: str(claims.preferred_username) ?? str(claims.email),
      })),
  },
  slack,
  atlassian: plain,
  notion: plain,
  linear: plain,
  canva: plain,
  airtable: plain,
  miro: plain,
  monday: plain,
  hubspot: plain,
  asana,
  box: plain,
  zoom: plain,
  dropbox: plain,
};
