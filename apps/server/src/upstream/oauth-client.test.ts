import { afterEach, expect, test, vi } from "vitest";
import { fakeAs, idToken, providerRow } from "../testing/upstream.js";
import {
  buildAuthorizeUrl,
  exchangeCode,
  refresh,
  revokeAtProvider,
  validateCallback,
} from "./oauth-client.js";
import { CANVA_SCOPES, PROVIDER_IDS } from "./providers.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const NOW = new Date("2026-12-08T12:00:00Z");
const DAY = 86_400_000;
const REDIRECT = "https://cowork.example.test/oauth/upstream/callback/x";
/** What a revoke that needed no refresh reports beside its outcome. */
const NO_REFRESH = { rotated: null, refreshFailed: null };

test("authorize_url_has_state_pkce_s256_scopes_and_redirect", () => {
  const p = providerRow("linear");
  const u = buildAuthorizeUrl(p, {
    state: "st",
    codeChallenge: "ch",
    redirectUri: REDIRECT,
  });
  expect(u.origin + u.pathname).toBe("https://as.example.test/authorize");
  expect(Object.fromEntries(u.searchParams)).toMatchObject({
    response_type: "code",
    client_id: "linear-client",
    redirect_uri: REDIRECT,
    state: "st",
    code_challenge: "ch",
    code_challenge_method: "S256",
    scope: "read write",
  });
});

test("slack_authorize_has_no_code_challenge", () => {
  const u = buildAuthorizeUrl(providerRow("slack"), {
    state: "st",
    codeChallenge: null,
    redirectUri: REDIRECT,
  });
  expect(u.searchParams.has("code_challenge")).toBe(false);
  expect(u.searchParams.get("scope")).toContain("chat:write");
});

test("canva_authorize_url_has_no_resource", () => {
  const p = providerRow("canva");
  const u = buildAuthorizeUrl(p, {
    state: "st",
    codeChallenge: "ch",
    redirectUri: REDIRECT,
  });
  expect(u.origin + u.pathname).toBe(
    "https://www.canva.com/api/oauth/authorize",
  );
  expect(u.searchParams.get("code_challenge_method")).toBe("S256");
  expect(u.searchParams.get("scope")).toBe(CANVA_SCOPES.join(" "));
  expect(u.searchParams.has("resource")).toBe(false);
});

test("canva_token_requests_carry_the_client_in_the_form", async () => {
  const p = providerRow("canva", { tokenUrl: "https://as.example.test/token" });
  const as = fakeAs((app) =>
    app.post("/token", (c) =>
      c.json({ access_token: "a", token_type: "Bearer", refresh_token: "r" }),
    ),
  );
  await exchangeCode(
    p,
    { code: "c", codeVerifier: "v".repeat(43), redirectUri: REDIRECT },
    as.fetch,
    { now: NOW },
  );
  await refresh(p, "r", as.fetch, { now: NOW });
  expect(as.seen).toHaveLength(2);
  for (const s of as.seen) {
    expect(s.form.get("client_id")).toBe("canva-client");
    expect(s.form.get("client_secret")).toBe("canva-secret");
    expect(s.headers.has("authorization")).toBe(false);
    expect(s.form.has("resource")).toBe(false);
  }
});

test("authorize_url_shows_the_account_chooser_where_the_provider_has_one", () => {
  const prompt = Object.fromEntries(
    PROVIDER_IDS.map((id) => {
      const u = buildAuthorizeUrl(providerRow(id), {
        state: "st",
        codeChallenge: "ch",
        redirectUri: REDIRECT,
      });
      return [id, u.searchParams.get("prompt")];
    }),
  );
  expect(prompt).toEqual({
    google: "consent select_account",
    microsoft: "select_account",
    github: "select_account",
    slack: null,
    atlassian: null,
    linear: null,
    notion: null,
    canva: null,
    airtable: null,
    miro: null,
    monday: null,
    hubspot: null,
    asana: null,
    box: null,
    zoom: null,
    dropbox: null,
  });
  const google = buildAuthorizeUrl(providerRow("google"), {
    state: "st",
    codeChallenge: "ch",
    redirectUri: REDIRECT,
  });
  expect(google.searchParams.get("access_type")).toBe("offline");
});

test("dcr_authorize_and_token_send_resource", async () => {
  const p = providerRow("atlassian", {
    mcpResourceUrl: "https://mcp.atlassian.com/v2/mcp",
  });
  const u = buildAuthorizeUrl(p, {
    state: "st",
    codeChallenge: "ch",
    redirectUri: REDIRECT,
  });
  expect(u.searchParams.get("resource")).toBe(
    "https://mcp.atlassian.com/v2/mcp",
  );
  const as = fakeAs((app) =>
    app.post("/token", (c) =>
      c.json({
        access_token: "a",
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: "r",
      }),
    ),
  );
  await exchangeCode(
    p,
    { code: "c", codeVerifier: "v".repeat(43), redirectUri: REDIRECT },
    as.fetch,
    { now: NOW },
  );
  await refresh(p, "r", as.fetch, { now: NOW });
  for (const s of as.seen)
    expect(s.form.get("resource")).toBe("https://mcp.atlassian.com/v2/mcp");
  expect(as.seen.map((s) => s.form.get("grant_type"))).toEqual([
    "authorization_code",
    "refresh_token",
  ]);
  expect(as.seen[0]?.form.get("code_verifier")).toBe("v".repeat(43));
});

test("airtable_resource_is_the_root", () => {
  const u = buildAuthorizeUrl(providerRow("airtable"), {
    state: "st",
    codeChallenge: "ch",
    redirectUri: REDIRECT,
  });
  expect(u.searchParams.get("resource")).toBe("https://mcp.airtable.com");
});

test.each(["github", "monday", "hubspot"] as const)(
  "no_scopes_sends_no_scope_parameter %s",
  (id) => {
    const u = buildAuthorizeUrl(providerRow(id), {
      state: "st",
      codeChallenge: "ch",
      redirectUri: REDIRECT,
    });
    expect(u.searchParams.has("scope")).toBe(false);
  },
);

test("dropbox_asks_for_offline_access", () => {
  const u = buildAuthorizeUrl(providerRow("dropbox"), {
    state: "st",
    codeChallenge: "ch",
    redirectUri: REDIRECT,
  });
  expect(u.searchParams.get("token_access_type")).toBe("offline");
  expect(u.searchParams.get("scope")).toBe(
    "account_info.read files.metadata.read files.content.read files.content.write sharing.read sharing.write file_requests.read file_requests.write",
  );
});

test("validate_callback_checks_state_and_iss", () => {
  const p = providerRow("google");
  const ok = validateCallback(
    p,
    new URLSearchParams({
      code: "c",
      state: "st",
      iss: "https://accounts.google.com",
    }),
    "st",
  );
  expect(ok).toEqual({ ok: true, code: "c" });
  expect(
    validateCallback(
      p,
      new URLSearchParams({ code: "c", state: "other" }),
      "st",
    ).ok,
  ).toBe(false);
  expect(
    validateCallback(
      p,
      new URLSearchParams({ code: "c", state: "st", iss: "https://evil.test" }),
      "st",
    ).ok,
  ).toBe(false);
  const denied = validateCallback(
    p,
    new URLSearchParams({ error: "access_denied", state: "st" }),
    "st",
  );
  expect(denied).toEqual({ ok: false, error: "access_denied" });
});

test("microsoft_account_id_is_oid_from_id_token", async () => {
  const p = providerRow("microsoft");
  const as = fakeAs((app) =>
    app.post("/t1/oauth2/v2.0/token", (c) =>
      c.json({
        access_token: "a",
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: "r",
        scope: "User.Read Mail.Send",
        id_token: idToken({
          iss: "https://login.microsoftonline.com/t1/v2.0",
          aud: "microsoft-client",
          sub: "pairwise",
          oid: "object-id",
          preferred_username: "a@example.test",
        }),
      }),
    ),
  );
  const t = await exchangeCode(
    { ...p, tokenUrl: "https://as.example.test/t1/oauth2/v2.0/token" },
    { code: "c", codeVerifier: "v".repeat(43), redirectUri: REDIRECT },
    as.fetch,
    { now: NOW },
  );
  expect(t.account).toEqual({ id: "object-id", label: "a@example.test" });
  expect(t.scopes).toEqual(["User.Read", "Mail.Send"]);
  expect(t.accessExpiresAt?.getTime()).toBe(NOW.getTime() + 3_600_000);
  expect(t.refreshExpiresAt?.getTime()).toBe(NOW.getTime() + 90 * DAY);
});

test("id_token_issuer_mismatch_is_error", async () => {
  for (const id of ["google", "microsoft"] as const) {
    const as = fakeAs((app) =>
      app.post("/token", (c) =>
        c.json({
          access_token: "a",
          token_type: "Bearer",
          id_token: idToken({
            iss: "https://evil.test",
            aud: `${id}-client`,
            sub: "s",
          }),
        }),
      ),
    );
    const p = providerRow(id, { tokenUrl: "https://as.example.test/token" });
    await expect(
      exchangeCode(
        p,
        { code: "c", codeVerifier: null, redirectUri: REDIRECT },
        as.fetch,
      ),
    ).rejects.toThrow(/id_token/);
  }
});

test("google_refresh_without_refresh_token_keeps_old", async () => {
  const as = fakeAs((app) =>
    app.post("/token", (c) =>
      c.json({ access_token: "a2", token_type: "Bearer", expires_in: 3599 }),
    ),
  );
  const r = await refresh(
    providerRow("google", { tokenUrl: "https://as.example.test/token" }),
    "r-old",
    as.fetch,
    { now: NOW },
  );
  expect(r).toMatchObject({
    ok: true,
    tokens: { accessToken: "a2", refreshToken: "r-old" },
  });
});

test("invalid_grant_400_is_dead_and_5xx_is_transient", async () => {
  const p = providerRow("linear");
  const dead = fakeAs((app) =>
    app.post("/token", (c) => c.json({ error: "invalid_grant" }, 400)),
  );
  expect(await refresh(p, "r", dead.fetch)).toEqual({
    ok: false,
    dead: true,
    error: "invalid_grant",
    status: 400,
  });
  const down = fakeAs((app) => app.post("/token", (c) => c.text("oops", 503)));
  expect(await refresh(p, "r", down.fetch)).toMatchObject({
    ok: false,
    dead: false,
    status: 503,
  });
});

test("refresh_without_a_client_sends_nothing", async () => {
  const as = fakeAs(() => {});
  expect(
    await refresh(providerRow("linear", { client: null }), "r", as.fetch),
  ).toEqual({ ok: false, dead: false, error: "no_client", status: null });
  expect(as.seen).toEqual([]);
});

test("refresh_times_out_after_10_s_as_transient", async () => {
  const hang = ((_: unknown, init?: RequestInit) =>
    new Promise((_r, reject) =>
      init?.signal?.addEventListener("abort", () =>
        reject(init.signal?.reason),
      ),
    )) as typeof fetch;
  const r = await refresh(providerRow("linear"), "r", hang, { timeoutMs: 20 });
  expect(r).toEqual({
    ok: false,
    dead: false,
    error: "timeout",
    status: null,
  });
});

test("linear_refresh_sets_refresh_expires_25_days_from_now", async () => {
  const as = fakeAs((app) =>
    app.post("/token", (c) =>
      c.json({
        access_token: "a",
        token_type: "Bearer",
        expires_in: 86399,
        refresh_token: "r2",
      }),
    ),
  );
  const r = await refresh(providerRow("linear"), "r", as.fetch, { now: NOW });
  expect(r.ok && r.tokens.refreshExpiresAt?.getTime()).toBe(
    NOW.getTime() + 25 * DAY,
  );
  // GitHub's own refresh_token_expires_in wins over the window.
  const gh = fakeAs((app) =>
    app.post("/login/oauth/access_token", (c) =>
      c.json({
        access_token: "ghu_x",
        token_type: "bearer",
        expires_in: 28800,
        refresh_token: "ghr_y",
        refresh_token_expires_in: 15811200,
        scope: "",
      }),
    ),
  );
  const g = await refresh(
    providerRow("github", {
      tokenUrl: "https://as.example.test/login/oauth/access_token",
    }),
    "ghr_old",
    gh.fetch,
    { now: NOW },
  );
  expect(g.ok && g.tokens.refreshExpiresAt?.getTime()).toBe(
    NOW.getTime() + 15811200_000,
  );
});

test("github_revoke_uses_basic_and_json_body", async () => {
  const as = fakeAs((app) => {
    app.delete("/applications/:client/grant", (c) => c.body(null, 204));
    app.post("/login/oauth/access_token", (c) =>
      c.json({
        access_token: "ghu_new",
        token_type: "bearer",
        expires_in: 28800,
        refresh_token: "ghr_new",
      }),
    );
  });
  const p = providerRow("github", {
    revokeUrl: "https://as.example.test/applications/{client_id}/grant",
    tokenUrl: "https://as.example.test/login/oauth/access_token",
  });
  const r = await revokeAtProvider(
    p,
    {
      access: "ghu_live",
      refresh: "ghr_x",
      accessExpiresAt: new Date(Date.now() + 3_600_000),
    },
    as.fetch,
  );
  expect(r).toEqual({ status: 204, confirmed: true, ...NO_REFRESH });
  const del = as.seen.find((s) => s.method === "DELETE");
  expect(del?.url.pathname).toBe("/applications/github-client/grant");
  expect(del?.headers.get("authorization")).toBe(
    `Basic ${Buffer.from("github-client:github-secret").toString("base64")}`,
  );
  expect(del?.json).toEqual({ access_token: "ghu_live" });
  // An expired access token is refreshed first, then revoked.
  const again = fakeAs((app) => {
    app.delete("/applications/:client/grant", (c) => c.body(null, 204));
    app.post("/login/oauth/access_token", (c) =>
      c.json({
        access_token: "ghu_new",
        token_type: "bearer",
        refresh_token: "ghr_new",
      }),
    );
  });
  await revokeAtProvider(
    p,
    {
      access: "ghu_old",
      refresh: "ghr_x",
      accessExpiresAt: new Date(Date.now() - 1000),
    },
    again.fetch,
  );
  expect(again.seen.map((s) => s.method)).toEqual(["POST", "DELETE"]);
  expect(again.seen[1]?.json).toEqual({ access_token: "ghu_new" });
});

test("github_expired_access_without_a_refresh_token_is_still_sent", async () => {
  const as = fakeAs((app) =>
    app.delete("/applications/:client/grant", (c) => c.body(null, 404)),
  );
  const r = await revokeAtProvider(
    providerRow("github", {
      revokeUrl: "https://as.example.test/applications/{client_id}/grant",
    }),
    { access: "ghu_old", refresh: null, accessExpiresAt: new Date(0) },
    as.fetch,
  );
  expect(as.seen.map((s) => s.json)).toEqual([{ access_token: "ghu_old" }]);
  expect(r).toEqual({ status: 404, confirmed: false, ...NO_REFRESH });
});

const LIVE = {
  access: "live",
  refresh: "r",
  accessExpiresAt: new Date(Date.now() + 3_600_000),
};

test("dropbox_revokes_with_a_bearer_access_token", async () => {
  const as = fakeAs((app) =>
    app.post("/2/auth/token/revoke", (c) => c.json(null)),
  );
  const r = await revokeAtProvider(providerRow("dropbox"), LIVE, as.fetch);
  expect(r).toEqual({ status: 200, confirmed: true, ...NO_REFRESH });
  expect(as.seen).toHaveLength(1);
  const [sent] = as.seen;
  expect(sent?.method).toBe("POST");
  expect(sent?.url.href).toBe("https://api.dropboxapi.com/2/auth/token/revoke");
  expect(sent?.headers.get("authorization")).toBe("Bearer live");
  expect(sent?.form.toString()).toBe("");
});

test("zoom_revokes_the_access_token_with_basic_auth", async () => {
  const as = fakeAs((app) =>
    app.post("/oauth/revoke", (c) => c.json({ status: "success" })),
  );
  const r = await revokeAtProvider(providerRow("zoom"), LIVE, as.fetch);
  expect(r).toEqual({ status: 200, confirmed: true, ...NO_REFRESH });
  expect(as.seen).toHaveLength(1);
  const [sent] = as.seen;
  expect(sent?.method).toBe("POST");
  expect(sent?.url.href).toBe("https://zoom.us/oauth/revoke");
  expect(sent?.headers.get("authorization")).toMatch(/^Basic /);
  expect(sent?.form.toString()).toBe("token=live");
});

const LIVE_ACCESS_REVOKES = ["slack", "dropbox", "zoom"] as const;
const LOCAL = {
  tokenUrl: "https://as.example.test/token",
  revokeUrl: "https://as.example.test/revoke",
};
const EXPIRED = { access: "old", refresh: "r", accessExpiresAt: new Date(0) };

test.each(LIVE_ACCESS_REVOKES)(
  "expired_access_is_refreshed_before_revoke %s",
  async (id) => {
    const as = fakeAs((app) => {
      app.post("/token", (c) =>
        c.json({
          ok: true,
          access_token: "fresh",
          token_type: "bearer",
          refresh_token: "r2",
        }),
      );
      app.post("/revoke", (c) => c.json({ ok: true }));
    });
    const r = await revokeAtProvider(providerRow(id, LOCAL), EXPIRED, as.fetch);
    expect(r).toEqual({
      status: 200,
      confirmed: true,
      rotated: expect.objectContaining({
        accessToken: "fresh",
        refreshToken: "r2",
      }),
      refreshFailed: null,
    });
    expect(as.seen.map((s) => s.url.pathname)).toEqual(["/token", "/revoke"]);
    const sent = as.seen[1];
    expect(
      sent?.form.get("token") ?? sent?.headers.get("authorization"),
    ).toMatch(/^(Bearer )?fresh$/);

    const json = (body: unknown, status: number) => () =>
      Response.json(body, { status });
    const refused =
      id === "slack"
        ? {
            dead: json({ ok: false, error: "invalid_refresh_token" }, 200),
            client: json({ ok: false, error: "invalid_auth" }, 200),
          }
        : {
            dead: json({ error: "invalid_grant" }, 400),
            client: json({ error: "invalid_client" }, 401),
          };
    for (const [answer, refreshFailed] of [
      [refused.dead, "dead"],
      [refused.client, null],
      [() => new Response("down", { status: 503 }), "unanswered"],
      [json({}, 200), "unanswered"],
    ] as const) {
      const failing = fakeAs((app) => app.post("/token", answer));
      expect(
        await revokeAtProvider(providerRow(id, LOCAL), EXPIRED, failing.fetch),
      ).toEqual({
        status: null,
        confirmed: false,
        rotated: null,
        refreshFailed,
      });
      expect(failing.seen.map((s) => s.url.pathname)).toEqual(["/token"]);
    }
    const lost = (() =>
      Promise.reject(new TypeError("fetch failed"))) as typeof fetch;
    expect(
      await revokeAtProvider(providerRow(id, LOCAL), EXPIRED, lost),
    ).toMatchObject({ refreshFailed: "unanswered" });
    // No client: nothing is sent, so no answer can be lost.
    expect(
      await revokeAtProvider(
        providerRow(id, { ...LOCAL, client: null }),
        EXPIRED,
        lost,
      ),
    ).toEqual({ status: null, confirmed: false, ...NO_REFRESH });
  },
);

test("a_refused_revoke_still_reports_the_rotated_pair", async () => {
  const as = fakeAs((app) => {
    app.post("/token", (c) =>
      c.json({ access_token: "fresh", refresh_token: "r2" }),
    );
    app.post("/revoke", (c) => c.body(null, 503));
  });
  expect(
    await revokeAtProvider(providerRow("zoom", LOCAL), EXPIRED, as.fetch),
  ).toMatchObject({
    status: 503,
    confirmed: false,
    rotated: { accessToken: "fresh", refreshToken: "r2" },
  });
});

test.each([
  ["slack", 200, '{"ok":false,"error":"token_revoked"}', true],
  ["slack", 200, '{"ok":false,"error":"token_expired"}', false],
  ["slack", 200, '{"ok":false,"error":"fatal_error"}', false],
  ["google", 400, '{"error":"invalid_token"}', true],
  ["google", 400, '{"error":"invalid_request"}', false],
  ["google", 401, '{"error":"invalid_client"}', false],
  ["google", 400, "<html>Bad Request</html>", false],
  ["linear", 400, '{"error":"invalid_token"}', false],
] as const)(
  "dead_token_answers_count_as_revoked: %s %i %s",
  async (id, status, body, confirmed) => {
    const as = fakeAs((app) =>
      app.post("/revoke", (c) => c.body(body, status)),
    );
    expect(
      await revokeAtProvider(providerRow(id, LOCAL), LIVE, as.fetch),
    ).toEqual({ status, confirmed, ...NO_REFRESH });
  },
);

test("google_dead_access_token_says_nothing_about_the_grant", async () => {
  const as = fakeAs((app) =>
    app.post("/revoke", (c) => c.json({ error: "invalid_token" }, 400)),
  );
  expect(
    await revokeAtProvider(
      providerRow("google", LOCAL),
      { ...EXPIRED, refresh: null },
      as.fetch,
    ),
  ).toEqual({ status: 400, confirmed: false, ...NO_REFRESH });
});

test("a_slow_refresh_leaves_the_revoke_its_own_time", async () => {
  const timers: AbortController[] = [];
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
    const c = new AbortController();
    timers.push(c);
    return c.signal;
  });
  const slow = (async (url: string, init?: RequestInit) => {
    if (url === LOCAL.tokenUrl) {
      // The refresh answers just as every timer started so far runs out.
      for (const t of timers) t.abort();
      return Response.json({ ok: true, access_token: "fresh" });
    }
    init?.signal?.throwIfAborted();
    return Response.json({ ok: true });
  }) as typeof fetch;
  expect(
    await revokeAtProvider(providerRow("slack", LOCAL), EXPIRED, slow),
  ).toMatchObject({ status: 200, confirmed: true });
});

test("a_hung_revoke_times_out", async () => {
  const timer = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(timer.signal);
  const hung = ((_url: string, init?: RequestInit) => {
    timer.abort();
    // Without the signal the vendor "answers", so losing the timeout fails the test instead of hanging it.
    return init?.signal?.aborted
      ? Promise.reject(init.signal.reason)
      : Promise.resolve(new Response(null, { status: 200 }));
  }) as typeof fetch;
  for (const id of ["dropbox", "github", "linear"] as const)
    expect(
      await revokeAtProvider(
        providerRow(id, LOCAL),
        { access: "a", refresh: "r", accessExpiresAt: null },
        hung,
      ),
    ).toEqual({ status: null, confirmed: false, ...NO_REFRESH });
});

test.each([
  ["slack", 200, '{"ok":true}', true],
  ["slack", 200, '{"ok":false,"error":"invalid_auth"}', false],
  ["slack", 200, "not json", false],
  ["linear", 200, "", true],
  ["linear", 200, "not json", true],
  ["linear", 503, "", false],
] as const)(
  "revoke_reports_the_outcome %s %i %j",
  async (id, status, body, confirmed) => {
    const as = fakeAs((app) =>
      app.post("/revoke", (c) => c.body(body, status)),
    );
    expect(
      await revokeAtProvider(
        providerRow(id, LOCAL),
        { access: "a", refresh: "r", accessExpiresAt: null },
        as.fetch,
      ),
    ).toEqual({ status, confirmed, ...NO_REFRESH });
  },
);

test.each(["google", "canva", "asana", "box"] as const)(
  "generic_revoke_sends_the_refresh_token_without_refreshing %s",
  async (id) => {
    const as = fakeAs((app) => app.post("/revoke", (c) => c.body(null, 200)));
    await revokeAtProvider(providerRow(id, LOCAL), EXPIRED, as.fetch);
    expect(as.seen.map((s) => s.url.pathname)).toEqual(["/revoke"]);
    expect(as.seen[0]?.form.get("token")).toBe("r");
  },
);

test("generic_revoke_falls_back_to_the_access_token", async () => {
  const as = fakeAs((app) => app.post("/revoke", (c) => c.body(null, 200)));
  await revokeAtProvider(
    providerRow("linear", LOCAL),
    { ...LIVE, refresh: null },
    as.fetch,
  );
  expect(as.seen[0]?.form.get("token")).toBe("live");
});

test("revoke_without_an_endpoint_sends_nothing", async () => {
  const as = fakeAs(() => {});
  expect(
    await revokeAtProvider(
      providerRow("microsoft"),
      { access: "a", refresh: "r", accessExpiresAt: null },
      as.fetch,
    ),
  ).toEqual({ status: null, confirmed: false, ...NO_REFRESH });
  expect(as.seen).toEqual([]);
});

test("revoke_swallows_errors", async () => {
  const boom = (() => Promise.reject(new Error("network"))) as typeof fetch;
  for (const id of [
    "github",
    "google",
    "slack",
    "linear",
    "microsoft",
  ] as const) {
    await expect(
      revokeAtProvider(
        providerRow(id, {
          revokeUrl:
            providerRow(id).revokeUrl ?? "https://as.example.test/revoke",
        }),
        { access: "a", refresh: "r", accessExpiresAt: null },
        boom,
      ),
    ).resolves.toEqual({ status: null, confirmed: false, ...NO_REFRESH });
  }
});
