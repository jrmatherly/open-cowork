// Copied from AI-OS-MultiUser apps/server/src/auth/auth.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { type Config, type Db, isLocalhost } from "@open-cowork/core";
import { betterAuth } from "better-auth";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import {
  OIDC_SCOPES,
  POCKET_PROVIDER_ID,
  type PocketClaims,
  parsePocketClaims,
} from "../identity/claims.js";
import { linkAccount } from "../identity/login.js";
import { revokeSessionTokens } from "../mcp/tokens.js";

// new code: Better Auth's own bound for the discovery retry a sign-in runs.
const DISCOVERY_TIMEOUT_MS = 10_000;

// new code: Better Auth 1.7.29 has no startup discovery timeout option.
/**
 * Bounds genericOAuth's startup discovery, which Better Auth runs with no
 * timeout while every request awaits it: a Pocket ID that accepts and never
 * answers would hold them all. Past the bound, init leaves every provider to
 * the plugin's own retry, which the next sign-in runs with a 10 s timeout.
 */
function boundDiscovery<P extends ReturnType<typeof genericOAuth>>(
  plugin: P,
  ms: number,
): P {
  const { init } = plugin;
  return {
    ...plugin,
    init: (ctx) => {
      let timer: NodeJS.Timeout | undefined;
      const timedOut = new Promise<Awaited<ReturnType<typeof init>>>((r) => {
        timer = setTimeout(() => {
          ctx.logger.warn(
            "Pocket ID discovery timed out; sign-in will retry it",
          );
          r({
            // An internal Better Auth 1.7.29 field the cast hides from the compiler. On an upgrade,
            // discovery-timeout.test.ts ("after a timed-out boot") fails if it was renamed.
            context: {
              genericOAuthPendingDiscovery: new Map(
                plugin.options.config.map((c) => [c.providerId, c]),
              ),
            },
          } as Awaited<ReturnType<typeof init>>);
        }, ms);
      });
      return Promise.race([init(ctx), timedOut]).finally(() =>
        clearTimeout(timer),
      );
    },
  };
}

/**
 * A Better Auth instance for one host, with no password sign-in. With
 * `onLogin` it signs in through Pocket ID; without it (migrations) no
 * provider is configured, so creating it reaches no network.
 */
export function createAuth(deps: {
  config: Config;
  db: Db;
  baseURL: string;
  // new code: the admin host's instance gets its own cookie names.
  cookiePrefix?: "ocw" | "ocw-admin";
  log?: (line: string) => void;
  // new code: Pocket ID sign-in, and its startup discovery bound (tests shorten it).
  onLogin?: (c: PocketClaims) => Promise<unknown>;
  discoveryTimeoutMs?: number;
}) {
  const { config, db, log, baseURL, onLogin } = deps;
  // new code: the public host keeps the default prefix.
  const cookiePrefix = deps.cookiePrefix ?? "ocw";
  const trustedProxies = config.clientIpTrustedProxies;
  // new code: Pocket ID through genericOAuth; the claims and the membership gate are ours.
  const pocketId = (login: (c: PocketClaims) => Promise<unknown>) =>
    boundDiscovery(
      genericOAuth({
        config: [
          {
            providerId: POCKET_PROVIDER_ID,
            clientId: config.pocketId.clientId,
            clientSecret: config.pocketId.clientSecret,
            discoveryUrl: `${config.pocketId.issuer}/.well-known/openid-configuration`,
            scopes: [...OIDC_SCOPES],
            pkce: true,
            authentication: "basic",
            requireIdTokenVerification: true,
            // A throw here is a bare 500, not a redirect, so a failed login record returns an empty
            // email, which Better Auth refuses (email_not_found). The gate is user.validateUserInfo below.
            mapProfileToUser: async (profile) => {
              const c = parsePocketClaims(profile);
              try {
                if (c) await login(c);
              } catch (e) {
                log?.(
                  `error: auth.record_login ${e instanceof Error ? e.name : "unknown"}`,
                );
                return { email: "", name: "", emailVerified: false };
              }
              return {
                email: c?.email ?? String(profile.email ?? ""),
                name: c?.name ?? c?.email ?? "",
                emailVerified: profile.email_verified === true,
              };
            },
          },
        ],
      }),
      deps.discoveryTimeoutMs ?? DISCOVERY_TIMEOUT_MS,
    );
  return betterAuth({
    // Its messages only: an argument can be an error carrying database text or
    // a value. A message is quoted, so a request value in it with a newline
    // cannot forge a second line.
    ...(log && {
      logger: {
        log: (level, message: unknown, ...args) =>
          log(
            `better-auth ${level}: ${
              typeof message === "string"
                ? JSON.stringify(message)
                : (message?.constructor?.name ?? typeof message)
            }${args
              .filter((a) => a instanceof Error)
              .map((a) => ` (${a.name})`)
              .join("")}`,
          ),
      },
    }),
    baseURL,
    // new code: loadConfig has parsed AUTH_SECRETS with core's parseAuthSecrets (≥32 characters each).
    secrets: config.authSecrets,
    database: {
      dialect: db.authDialect,
      type: "postgres",
      schemaName: "auth",
      transaction: true,
    },
    emailAndPassword: { enabled: false },
    // new code: only Pocket ID sign-in, sign-out and get-session are used; the rest 404.
    // Exact match after the base path, so /reset-password/:token stays (no password provider behind it).
    disabledPaths: [
      "/sign-up/email",
      "/sign-in/email",
      "/reset-password",
      "/verify-password",
      "/verify-email",
      "/send-verification-email",
      "/change-email",
      "/change-password",
      "/update-session",
      "/update-user",
      "/delete-user",
      "/delete-user/callback",
      "/request-password-reset",
      "/list-sessions",
      "/revoke-session",
      "/revoke-sessions",
      "/revoke-other-sessions",
      "/link-social",
      "/list-accounts",
      "/unlink-account",
      "/refresh-token",
      "/get-access-token",
      "/account-info",
      "/error",
    ],
    // new code: no provider without onLogin, so migrations reach no network.
    plugins: onLogin ? [pocketId(onLogin)] : [],
    // new code: queued until the user+account transaction commits, so it may use db; it runs before the session is created.
    databaseHooks: {
      account: {
        create: {
          after: async (account) => {
            if (account.providerId === POCKET_PROVIDER_ID) {
              await linkAccount(db, account.accountId, account.userId);
            }
          },
        },
      },
      // new code: a browser sign-out ends the session's MCP tokens, as a desktop's does. After the delete, so a mint that held the row has committed.
      session: {
        delete: {
          after: (session) => revokeSessionTokens(db, session.id),
        },
      },
    },
    // new code: the membership gate. It runs inside Better Auth's user+account transaction, so it never touches db (PGlite would deadlock).
    user: {
      validateUserInfo: ({ source }) => {
        const c = parsePocketClaims(source.oauth?.profile);
        if (!c) return { error: "bad_claims" };
        if (!c.groups.includes(config.pocketId.usersGroup)) {
          return { error: "not_member" };
        }
      },
    },
    account: {
      // Encrypts the provider's access and refresh tokens at rest; the ID token stays plaintext.
      encryptOAuthTokens: true,
      // new code: a reused email lands on account_not_linked instead of joining another sub's user.
      accountLinking: { disableImplicitLinking: true },
    },
    session: {
      expiresIn: 604800,
      updateAge: 86400,
      cookieCache: { enabled: true, maxAge: 60 },
    },
    // new code: callback errors before the state is read (state_mismatch) go here too, not to /api/auth/error.
    onAPIError: { errorURL: "/auth/error" },
    rateLimit: { enabled: true, storage: "database" },
    advanced: {
      // new code: distinct cookie names per host, so one instance never reads the other's session.
      // Off localhost every name is __Host-, which a sibling host (a member's ws-<slug> page) cannot
      // plant with Domain=. Better Auth 1.7.29 only knows __Secure-, which useSecureCookies would prepend.
      useSecureCookies: false,
      ...(isLocalhost(baseURL)
        ? { cookiePrefix }
        : {
            cookiePrefix: `__Host-${cookiePrefix}`,
            defaultCookieAttributes: { secure: true },
          }),
      ipAddress: {
        ipAddressHeaders: [config.clientIpHeader],
        // Left out when empty, so a server with none behaves as before.
        ...(trustedProxies.length > 0 && { trustedProxies }),
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;
