import { expect, test } from "vitest";
import { providerRow } from "../testing/upstream.js";
import { ADAPTERS } from "./adapters.js";

const NOW = new Date("2026-12-08T12:00:00Z");
const ctx = (id: Parameters<typeof providerRow>[0]) => ({
  provider: providerRow(id),
  now: NOW,
});

test("github_200_bad_refresh_token_is_dead", () => {
  const r = ADAPTERS.github.parseToken(
    200,
    {
      error: "bad_refresh_token",
      error_description: "The refresh token passed is incorrect or expired.",
    },
    ctx("github"),
  );
  expect(r).toEqual({ error: "bad_refresh_token", dead: true });
  expect(
    ADAPTERS.github.parseToken(200, { error: "slow_down" }, ctx("github")),
  ).toEqual({ error: "slow_down", dead: false });
});

test("slack_flat_user_token_shape_is_parsed", () => {
  const flat = {
    ok: true,
    access_token: "xoxe.xoxp-1",
    token_type: "Bearer",
    scope: "search:read.public,chat:write",
    user_id: "U123",
    expires_in: 43200,
    refresh_token: "xoxe-1-r",
    team: { id: "T1", name: "Acme" },
  };
  const t = ADAPTERS.slack.parseToken(200, flat, ctx("slack"));
  expect(t).toMatchObject({
    accessToken: "xoxe.xoxp-1",
    refreshToken: "xoxe-1-r",
    scopes: ["search:read.public", "chat:write"],
    account: { id: "U123", label: "Acme" },
  });
  expect("accessExpiresAt" in t && t.accessExpiresAt?.getTime()).toBe(
    NOW.getTime() + 43_200_000,
  );
  const wrapped = ADAPTERS.slack.parseToken(
    200,
    {
      ok: true,
      team: { id: "T1", name: "Acme" },
      authed_user: {
        id: "U9",
        access_token: "xoxp-9",
        scope: "chat:write",
        token_type: "user",
      },
    },
    ctx("slack"),
  );
  expect(wrapped).toMatchObject({
    accessToken: "xoxp-9",
    account: { id: "U9", label: "Acme" },
  });
});

test("slack_dead_errors_vs_transient", () => {
  for (const e of ["invalid_refresh_token", "token_revoked", "token_expired"]) {
    expect(
      ADAPTERS.slack.parseToken(200, { ok: false, error: e }, ctx("slack")),
    ).toEqual({ error: e, dead: true });
  }
  for (const e of [
    "ratelimited",
    "internal_error",
    "service_unavailable",
    "fatal_error",
    "request_timeout",
  ]) {
    expect(
      ADAPTERS.slack.parseToken(200, { ok: false, error: e }, ctx("slack")),
    ).toEqual({ error: e, dead: false });
  }
});

test("asana_token_names_the_account", () => {
  const t = ADAPTERS.asana.parseToken(
    200,
    {
      access_token: "a",
      refresh_token: "r",
      expires_in: 3600,
      token_type: "bearer",
      data: { gid: "123", email: "u@example.test", name: "U" },
    },
    ctx("asana"),
  );
  expect(t).toMatchObject({
    accessToken: "a",
    refreshToken: "r",
    account: { id: "123", label: "u@example.test" },
  });
});

test("asana_token_without_data_still_parses", () => {
  const t = ADAPTERS.asana.parseToken(
    200,
    { access_token: "a", refresh_token: "r", expires_in: 3600 },
    ctx("asana"),
  );
  expect(t).toMatchObject({
    accessToken: "a",
    refreshToken: "r",
    account: { id: null, label: null },
  });
});

test("a_body_without_access_token_is_an_error_not_a_token", () => {
  expect(
    ADAPTERS.linear.parseToken(200, { token_type: "Bearer" }, ctx("linear")),
  ).toEqual({ error: "invalid_response", dead: false });
});

test.each([
  ["zoom", 401, { reason: "Invalid Token!", error: "invalid_request" }, true],
  ["zoom", 400, { error: "invalid_request" }, false],
  ["zoom", 400, { error: "invalid_grant" }, true],
  [
    "atlassian",
    403,
    {
      error: "unauthorized_client",
      error_description: "refresh_token is invalid",
    },
    true,
  ],
  ["atlassian", 401, { error: "access_denied" }, false],
  ["linear", 401, { error: "invalid_request" }, false],
  ["linear", 403, { error: "unauthorized_client" }, false],
] as const)("vendor_dead_grant_codes: %s %i %j", (id, status, body, dead) => {
  expect(ADAPTERS[id].parseToken(status, body, ctx(id))).toEqual({
    error: body.error,
    dead,
  });
});
