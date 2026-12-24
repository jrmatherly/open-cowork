// Vitest-free, so helpers outside a test run (testing/agents.ts) can build deps.
import type { Config, Db } from "@open-cowork/core";
import { createAuth } from "../auth/auth.js";
import type { ServerDeps } from "../deps.js";
import type { PocketClaims } from "../identity/claims.js";
import { type PocketIdAdmin, PocketIdError } from "../identity/pocket-id.js";

const unreachable = async (): Promise<never> => {
  throw new PocketIdError("timeout");
};

/** A Pocket ID whose every call times out. */
export const unreachablePocket = (): PocketIdAdmin => ({
  listUsers: unreachable,
  listGroups: unreachable,
  createUser: unreachable,
  getUser: unreachable,
  setUserGroups: unreachable,
});

/**
 * Real Better Auth on `ctx.db`, a silent log, the real clock and a Pocket ID
 * that always times out, each overridable. Pocket ID sign-in is configured only when `onLogin` is given.
 */
export function makeTestDeps(
  ctx: { db: Db; config: Config },
  overrides: Partial<ServerDeps> = {},
  opts: { onLogin?: (c: PocketClaims) => Promise<unknown> } = {},
): ServerDeps {
  const { db, config } = ctx;
  const { onLogin } = opts;
  // Passed to Better Auth too, so its lines reach the test's log, not the console.
  const log = overrides.log ?? (() => {});
  return {
    config,
    db,
    auth: createAuth({ config, db, baseURL: config.publicUrl, log, onLogin }),
    adminAuth: createAuth({
      config,
      db,
      baseURL: config.adminUrl,
      cookiePrefix: "ocw-admin",
      log,
      onLogin,
    }),
    log,
    now: Date.now,
    accessRevoked: [],
    pocketId: unreachablePocket(),
    ...overrides,
  };
}

/** MCP and its token exchange on, with members' own skills on or off. */
export const withMemberSkills = (
  config: Config,
  memberSkills: boolean,
): Config => ({
  ...config,
  mcp: {
    introspection: { clientId: "vmcp-tools", clientSecret: "i" },
    namespace: "mcp",
    policyName: "mcp-policy",
    vmcpName: "tools",
    exchangeClientSecret: "x",
    internalPort: 0,
    memberSkills,
  },
});
