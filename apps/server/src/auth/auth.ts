// Copied from AI-OS-MultiUser apps/server/src/auth/auth.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { type Config, type Db, isLocalhost } from "@open-cowork/core";
import { betterAuth } from "better-auth";

/**
 * The base Better Auth instance: no plugins, no password sign-in. P2 adds
 * Pocket ID. `baseURL` is a parameter so the admin host can have its own.
 */
export function createAuth(deps: {
  config: Config;
  db: Db;
  log?: (line: string) => void;
  baseURL: string;
}) {
  const { config, db, log, baseURL } = deps;
  const trustedProxies = config.clientIpTrustedProxies;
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
    // Encrypts the provider's access and refresh tokens at rest.
    account: { encryptOAuthTokens: true },
    session: {
      expiresIn: 604800,
      updateAge: 86400,
      cookieCache: { enabled: true, maxAge: 60 },
    },
    rateLimit: { enabled: true, storage: "database" },
    advanced: {
      useSecureCookies: !isLocalhost(baseURL),
      ipAddress: {
        ipAddressHeaders: [config.clientIpHeader],
        // Left out when empty, so a server with none behaves as before.
        ...(trustedProxies.length > 0 && { trustedProxies }),
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;
