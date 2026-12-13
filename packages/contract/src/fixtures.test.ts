import { expect, test } from "vitest";
import {
  accepts,
  fixtures,
  isSessionEnding,
  parseDenAuthDeepLink,
  SESSION_ENDING_CODES,
} from "./index.js";

const listedProvider = () =>
  (fixtures["llm-providers"] as { llmProviders: object[] }).llmProviders[0];

const expectations: Record<string, (body: unknown) => boolean> = {
  "runtime-config": accepts.runtimeConfig,
  features: accepts.features,
  exchange: accepts.exchange,
  me: accepts.me,
  orgs: accepts.orgs,
  "device-code": accepts.deviceCode,
  "device-token": accepts.deviceToken,
  "desktop-config": accepts.desktopConfig,
  "mcp-token": accepts.mcpToken,
  "mcp-connections": accepts.mcpConnections,
  "mcp-connect-start": accepts.mcpConnectStart,
  "llm-providers": accepts.llmProviders,
  "llm-provider-connect": (body) =>
    accepts.llmProviderConnect(body, listedProvider()),
  "error-session": (body) => isSessionEnding(401, body),
  "inference-providers": accepts.gatewayProviders,
  "marketplace-capabilities": accepts.marketplaceCapabilities,
  "me-library": accepts.meLibrary,
  "device-share-options": accepts.deviceShareOptions,
  "remote-devices": accepts.remoteDevices,
  "gateway-usage-status": accepts.gatewayUsageStatus,
};

test("every fixture file has an expectation", () => {
  expect(Object.keys(fixtures).sort()).toEqual(
    Object.keys(expectations).sort(),
  );
});

test.each(Object.entries(expectations))(
  "client accepts fixture %s",
  (name, fn) => expect(fn(fixtures[name])).toBe(true),
);

test("client rejects near-misses", () => {
  expect(accepts.me({ user: { id: "x" } })).toBe(false); // no email
  expect(accepts.meForDevice(fixtures.me, fixtures.orgs)).toBe(true);
  expect(
    accepts.meForDevice(
      { ...(fixtures.me as object), session: {} },
      fixtures.orgs,
    ),
  ).toBe(false);
  expect(
    accepts.meForDevice(fixtures.me, {
      ...(fixtures.orgs as object),
      activeOrgId: "other",
    }),
  ).toBe(false);
  expect(
    accepts.features({ features: { remoteDesktopDeviceLogin: "true" } }),
  ).toBe(false);
  expect(
    accepts.runtimeConfig({ denApiUrl: "ftp://cowork.example.test" }),
  ).toBe(false);
  expect(
    accepts.exchange({ ...(fixtures.exchange as object), token: "  " }),
  ).toBe(false);
  expect(
    accepts.orgs({ ...(fixtures.orgs as object), activeOrgId: null }),
  ).toBe(false);
  expect(accepts.orgs({ orgs: [], activeOrgId: "org_cowork" })).toBe(false);
  expect(accepts.deviceCode({ device_code: "x", user_code: "" })).toBe(false);
  expect(accepts.deviceToken({ access_token: "" })).toBe(false);
  expect(accepts.desktopConfig(null)).toBe(false);
});

test("mcp token needs token, expiresAt, organizationId and resource", () => {
  const token = {
    token: "ocw_m_x",
    expiresAt: "2026-12-08T00:00:00.000Z",
    organizationId: "org_cowork",
    resource: "https://cowork.example.test/mcp",
  };
  expect(accepts.mcpToken(token)).toBe(true);
  expect(accepts.mcpToken({ ...token, resource: undefined })).toBe(false);
});

test("session ends only on 401 with a termination code", () => {
  expect(isSessionEnding(401, { error: "token_revoked" })).toBe(true);
  expect(isSessionEnding(403, { error: "session_expired" })).toBe(false);
  expect(isSessionEnding(401, { error: "forbidden" })).toBe(false);
  expect(isSessionEnding(401, "session_expired")).toBe(false);
});

test("session-ending codes are the client's eight", () =>
  expect([...SESSION_ENDING_CODES].sort()).toEqual([
    "invalid_session",
    "invalid_token",
    "session_expired",
    "session_not_found",
    "session_revoked",
    "token_expired",
    "token_revoked",
    "unauthorized",
  ]));

test("deep link", () =>
  expect(
    parseDenAuthDeepLink(
      "openwork://den-auth?grant=g&denBaseUrl=https://cowork.example.test",
    ),
  ).toEqual({ grant: "g", denBaseUrl: "https://cowork.example.test" }));

test("deep link without a grant is rejected", () =>
  expect(
    parseDenAuthDeepLink(
      "openwork://den-auth?denBaseUrl=https://cowork.example.test",
    ),
  ).toBeNull());

test("mcp connections refuse an item the client would drop", () => {
  const good = fixtures["mcp-connections"] as { connections: object[] };
  expect(
    accepts.mcpConnections({
      connections: [...good.connections, { id: "x", name: "X" }],
    }),
  ).toBe(false);
  expect(accepts.mcpConnections({})).toBe(false);
  expect(accepts.mcpConnectStart({ status: "pending" })).toBe(false);
});

test("llm providers refuse what the desktop's sync would", () => {
  const list = fixtures["llm-providers"] as {
    llmProviders: Record<string, unknown>[];
  };
  const p = list.llmProviders[0] ?? {};
  expect(
    accepts.llmProviders({ llmProviders: [{ ...p, id: "ocw_llms" }] }),
  ).toBe(false);
  expect(
    accepts.llmProviders({
      llmProviders: [{ ...p, models: [{ id: "m", name: "m" }] }],
    }),
  ).toBe(false);
  // The app's parser drops a provider whose source it does not know; a dropped one counts as refused.
  expect(
    accepts.llmProviders({ llmProviders: [{ ...p, source: "cpa" }] }),
  ).toBe(false);
  expect(accepts.llmProviders({})).toBe(false);
  const connect = fixtures["llm-provider-connect"] as { llmProvider: object };
  expect(
    accepts.llmProviderConnect(
      { llmProvider: { ...connect.llmProvider, id: "lpr_other" } },
      p,
    ),
  ).toBe(false);
});

test("desktop settings reads refuse what the client would drop or reject", () => {
  for (const check of [
    accepts.gatewayProviders,
    accepts.marketplaceCapabilities,
    accepts.meLibrary,
    accepts.deviceShareOptions,
    accepts.remoteDevices,
    accepts.gatewayUsageStatus,
  ])
    expect(check({})).toBe(false);
  expect(accepts.gatewayProviders({ inferenceProviders: [{}] })).toBe(false);
  expect(accepts.marketplaceCapabilities({ items: [{}] })).toBe(false);
  expect(accepts.meLibrary({ items: [{}] })).toBe(false);
  expect(
    accepts.marketplaceCapabilities({
      items: [
        {
          configObjectId: "c",
          marketplaceId: null,
          objectType: "skill",
          pluginId: "p",
        },
      ],
    }),
  ).toBe(true);
  expect(
    accepts.meLibrary({ items: [{ type: "plugin", id: "p", name: "P" }] }),
  ).toBe(true);
});

test("usage status needs integer money and Z timestamps", () => {
  const status = fixtures["gateway-usage-status"] as {
    buckets: Record<string, unknown>[];
  };
  const withBucket = (patch: Record<string, unknown>) => ({
    ...status,
    buckets: [{ ...status.buckets[0], ...patch }],
  });
  expect(accepts.gatewayUsageStatus(withBucket({ usedMicroUsd: 1.5 }))).toBe(
    false,
  );
  expect(
    accepts.gatewayUsageStatus(
      withBucket({ resetAt: "2026-12-14T00:00:00+00:00" }),
    ),
  ).toBe(false);
});
