import { testConfig, testWorkspacesConfig } from "@open-cowork/core/testing";
import { beforeAll, expect, test } from "vitest";
import { testIdTokens } from "../testing/id-tokens.js";
import { workspaceIdTokens } from "./id-token.js";

const config = { ...testConfig, workspaces: testWorkspacesConfig };
const issuer = config.pocketId.issuer;
const aud = testWorkspacesConfig.oidcClientId;
const NOW = Date.parse("2026-12-13T12:00:00Z");
const OWNER = "11111111-1111-4111-8111-111111111111";

let tokens: Awaited<ReturnType<typeof testIdTokens>>;
let isOwner: ReturnType<typeof workspaceIdTokens>;
beforeAll(async () => {
  tokens = await testIdTokens();
  isOwner = workspaceIdTokens({ config, fetch: tokens.fetch, now: () => NOW });
});

const sign = (
  o: { sub?: string; aud?: string; iss?: string; exp?: number } = {},
) =>
  tokens.sign({
    sub: o.sub ?? OWNER,
    aud: o.aud ?? aud,
    iss: o.iss ?? issuer,
    now: NOW,
    exp: o.exp,
  });

test("accepts the owner's token", async () => {
  expect(await isOwner(await sign(), OWNER)).toBe(true);
});

test("rejects another sub, another audience, another issuer, an expired token, no cookie", async () => {
  const other = "22222222-2222-4222-8222-222222222222";
  for (const token of [
    await sign({ sub: other }),
    await sign({ aud: "open-cowork" }),
    await sign({ iss: "https://evil.example.test" }),
    await sign({ exp: Math.floor(NOW / 1000) - 120 }),
    undefined,
    "not-a-jwt",
  ]) {
    expect(await isOwner(token, OWNER)).toBe(false);
  }
});
