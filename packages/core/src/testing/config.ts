import type { Config } from "../config/config.js";

/** A valid Config for tests. Every secret here is a fixed, test-only value. */
export const testConfig: Config = {
  publicUrl: "https://cowork.test",
  adminUrl: "https://admin.cowork.test",
  databaseUrl: "postgres://localhost/cowork_test",
  authSecrets: [
    { version: 1, value: "test-only-secret-not-for-deployment-0123456789" },
  ],
  keyring: { current: "k1", keys: new Map([["k1", Buffer.alloc(32, 1)]]) },
  pocketId: {
    issuer: "https://id.cowork.test",
    clientId: "open-cowork",
    clientSecret: "test-client-secret",
    apiKey: "test-api-key",
    usersGroup: "cowork-users",
    adminsGroup: "cowork-admins",
    syncSeconds: 300,
  },
  org: { id: "org_cowork", slug: "cowork", name: "CoWork" },
  port: 8080,
  clientIpHeader: "x-forwarded-for",
  clientIpTrustedProxies: [],
};
