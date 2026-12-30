import type { Config } from "../config/config.js";

/** A valid Config for tests. Every secret here is a fixed, test-only value. */
export const testConfig: Config = {
  publicUrl: "https://cowork.test",
  adminUrl: "https://admin.cowork.test",
  databaseUrl: "postgres://localhost/cowork_test",
  databasePoolMax: 20,
  authSecrets: [
    { version: 1, value: "test-only-secret-not-for-deployment-0123456789" },
  ],
  keyring: { current: "k1", keys: new Map([["k1", Buffer.alloc(32, 1)]]) },
  pocketId: {
    issuer: "https://id.cowork.test",
    clientId: "open-cowork",
    clientSecret: "test-client-secret",
    apiKey: "test-api-key",
    usersGroup: "cowork_users",
    adminsGroup: "cowork_admins",
    groupPrefix: "cowork_",
    syncSeconds: 300,
  },
  org: { id: "org_cowork", slug: "cowork", name: "CoWork" },
  port: 8080,
  clientIpHeader: "x-forwarded-for",
  clientIpTrustedProxies: [],
  desktopRunners: false,
  computers: false,
  desktopAutomations: false,
};

/** A `cpa` block for tests that turn models on; `testConfig` keeps it absent. */
export const testCpaConfig: NonNullable<Config["cpa"]> = {
  baseUrl: "http://cpa.test",
  managementKey: "test-mgmt",
  d7Decision: null,
  userKeyRoute: null,
  serviceKeyRoute: null,
};

/** A `workspaces` block for tests that turn workspaces on; `testConfig` keeps it absent. */
export const testWorkspacesConfig: NonNullable<Config["workspaces"]> = {
  namespace: "workspaces",
  image: "ghcr.io/test/open-cowork-workspace:test",
  oidcClientId: "ws-test",
  idleMinutes: 30,
  maxRunning: 3,
  storage: "10Gi",
  connectFence: false,
  tools: false,
};

/** An `automations` block for tests that turn automations on; `testConfig` keeps it absent. */
export const testAutomationsConfig: NonNullable<Config["automations"]> = {
  image: `ghcr.io/anomalyco/opencode:1.18.33@sha256:${"0".repeat(64)}`,
  namespace: "automations",
  limitPerUser: 10,
  agentLimitPerUser: 5,
};
