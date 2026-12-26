import { type Config, seal } from "@open-cowork/core";
import { beforeEach, expect, test, vi } from "vitest";
import { COWORK_FILES_AUDIENCE } from "../direct/files-backend.js";
import { internalApp } from "../mcp/internal-app.js";
import {
  canaryToken,
  findActiveMcpToken,
  MCP_TOKEN_TTL_MS,
  mintAppHostToken,
  mintCliToken,
  mintMcpToken,
  revokeMcpToken,
} from "../mcp/tokens.js";
import { MEMBER_TOOLS_AUDIENCE } from "../member-tools/mcp.js";
import { REMOTE_SESSION_AUDIENCE } from "../remote-sessions/mcp.js";
import { HELPER_AUDIENCE } from "../skills/private.js";
import {
  createDesktopSessionRow,
  seedModelKey,
  seedUser,
  U1,
  U2,
  U3,
} from "../testing/identity.js";
import {
  fakeClock,
  forEachServerEngine,
  makeTestDeps,
  request,
} from "../testing/kit.js";
import { providerRow } from "../testing/upstream.js";
import { dcrSecretAad, seedProviders } from "./providers.js";
import { saveConnection, setAutomationOptIn } from "./store.js";

vi.mock("../mcp/tokens.js", async (importOriginal) => {
  const m = await importOriginal<typeof import("../mcp/tokens.js")>();
  return { ...m, findActiveMcpToken: vi.fn(m.findActiveMcpToken) };
});

const HOST = "open-cowork-internal.open-cowork.svc.cluster.local:8081";
const SECRET = "x+%:secret";
const URN_ACCESS = "urn:ietf:params:oauth:token-type:access_token";
const basic = (id: string, secret: string) =>
  `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}`;

const withMcp = (config: Config, exchange: string | null = SECRET): Config => ({
  ...config,
  mcp: {
    introspection: { clientId: "vmcp-tools", clientSecret: "intro" },
    namespace: "mcp",
    policyName: "mcp-policy",
    vmcpName: "tools",
    exchangeClientSecret: exchange ?? undefined,
    internalPort: 8081,
  },
});

forEachServerEngine("internal STS", ({ db, config }) => {
  const logs: string[] = [];
  const app = (exchange: string | null = SECRET) =>
    internalApp(
      makeTestDeps(
        { db, config: withMcp(config, exchange) },
        { log: (l) => logs.push(l) },
      ),
    );

  const exchange = (
    form: Record<string, string>,
    auth: string | null = basic("vmcp-tools", SECRET),
    a = app(),
  ) =>
    request(a, "POST", "/oauth/token", {
      host: HOST,
      form,
      ...(auth !== null && { headers: { authorization: auth } }),
    });

  const asUser = (
    token: string,
    audience = "urn:open-cowork:upstream:linear",
  ) => ({
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token: token,
    subject_token_type: URN_ACCESS,
    requested_token_type: URN_ACCESS,
    audience,
  });

  const store = () => ({
    db,
    keyring: config.keyring,
    providers: async () => providerRow("linear"),
    log: () => {},
  });
  const connect = (userId: string, access = `linear-${userId}`) =>
    saveConnection(store(), userId, "linear", {
      accessToken: access,
      accessExpiresAt: new Date(Date.now() + 3_600_000),
      refreshToken: null,
      refreshExpiresAt: null,
      scopes: [],
      account: { id: null, label: null },
    });
  const grant = (
    subject = "cowork_users",
    conditions: Record<string, string> = {},
  ) =>
    db.kysely
      .insertInto("app.mcp_grants")
      .values({
        subject_type: subject === "all" ? "all" : "group",
        subject: subject === "all" ? null : subject,
        backend: "linear",
        effect: "permit",
        actions: ["call"],
        conditions: JSON.stringify(conditions),
        created_by: "admin",
      })
      .execute();
  const token = async (
    userId: string,
    kind: "desktop" | "workspace" | "automation" | "artifact" = "desktop",
  ) =>
    (
      await mintMcpToken(db, {
        userId,
        clientKind: kind,
        subjectRef: {
          desktop: null,
          workspace: userId,
          automation: "a1",
          artifact: null,
        }[kind],
        scopes: ["mcp:read", "mcp:write"],
      })
    ).token;

  beforeEach(async () => {
    for (const t of [
      "app.upstream_connections",
      "app.mcp_tokens",
      "app.mcp_grants",
      "app.audit_log",
    ] as const) {
      if (t !== "app.audit_log") await db.kysely.deleteFrom(t).execute();
    }
    await db.kysely.deleteFrom("app.users").execute();
    await db.kysely.deleteFrom("app.upstream_providers").execute();
    await seedProviders(db, config);
    await db.kysely
      .updateTable("app.upstream_providers")
      .set({ enabled: true })
      .where("id", "=", "linear")
      .execute();
    await seedUser(db, U1);
    await seedUser(db, U2);
    vi.mocked(findActiveMcpToken).mockClear();
    logs.length = 0;
  });

  // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
  const json = async (r: Response): Promise<any> => r.json();

  test("exchange_returns_spec_fields_and_caps_expires_in_at_300", async () => {
    await grant();
    await connect(U1);
    const res = await exchange(asUser(await token(U1)));
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toEqual({
      access_token: `linear-${U1}`,
      issued_token_type: URN_ACCESS,
      token_type: "Bearer",
      expires_in: expect.any(Number),
    });
    expect(body.expires_in).toBeLessThanOrEqual(300);
    expect(body.expires_in).toBeGreaterThan(0);
  });

  test("expires_in_counts_from_after_a_failed_early_refresh", async () => {
    await grant();
    const secret = await seal(
      config.keyring,
      Buffer.from("secret"),
      dcrSecretAad("linear"),
    );
    await db.kysely
      .updateTable("app.upstream_providers")
      .set({
        token_url: "https://as.example.test/token",
        dcr_client_id: "linear-client",
        dcr_client_secret_enc: secret.ciphertext,
        dcr_client_secret_nonce: secret.nonce,
        dcr_client_secret_key_id: secret.keyId,
      })
      .where("id", "=", "linear")
      .execute();
    const clock = fakeClock();
    await saveConnection(store(), U1, "linear", {
      accessToken: "still-live",
      accessExpiresAt: new Date(clock.now() + 60_000),
      refreshToken: "refresh-1",
      refreshExpiresAt: null,
      scopes: [],
      account: { id: null, label: null },
    });
    const slow = internalApp(
      makeTestDeps(
        { db, config: withMcp(config) },
        {
          now: clock.now,
          log: (l) => logs.push(l),
          fetch: (async () => {
            clock.advance(8_000);
            return new Response("down", { status: 503 });
          }) as typeof fetch,
        },
      ),
    );
    const res = await exchange(asUser(await token(U1)), undefined, slow);
    expect(await json(res)).toMatchObject({
      access_token: "still-live",
      expires_in: 52,
    });
    expect(logs).toContain(
      "upstream: linear refresh failed (503 server_error)",
    );
  });

  test("basic_client_auth_is_url_decoded", async () => {
    await grant();
    await connect(U1);
    expect((await exchange(asUser(await token(U1)))).status).toBe(200);
    expect(
      (
        await exchange(
          asUser(await token(U1)),
          `Basic ${Buffer.from(`vmcp-tools:${SECRET}`).toString("base64")}`,
        )
      ).status,
    ).toBe(401);
  });

  test("form_client_auth_also_accepted", async () => {
    await grant();
    await connect(U1);
    const res = await exchange(
      {
        ...asUser(await token(U1)),
        client_id: "vmcp-tools",
        client_secret: SECRET,
      },
      null,
    );
    expect(res.status).toBe(200);
  });

  test("subject_token_type_short_or_urn_accepted", async () => {
    await grant();
    await connect(U1);
    const t = await token(U1);
    expect(
      (await exchange({ ...asUser(t), subject_token_type: "access_token" }))
        .status,
    ).toBe(200);
    expect(
      (
        await exchange({
          ...asUser(t),
          subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
        })
      ).status,
    ).toBe(400);
  });

  test("requested_token_type_other_than_access_token_is_refused", async () => {
    const res = await exchange({
      ...asUser(await token(U1)),
      requested_token_type: "urn:ietf:params:oauth:token-type:refresh_token",
    });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toBe("invalid_request");
  });

  test("exchange_returns_only_subject_users_token", async () => {
    await grant();
    await connect(U1);
    await connect(U2);
    expect(
      (await json(await exchange(asUser(await token(U1))))).access_token,
    ).toBe(`linear-${U1}`);
    expect(
      (await json(await exchange(asUser(await token(U2))))).access_token,
    ).toBe(`linear-${U2}`);
  });

  test("bad_client_auth_is_401_invalid_client_before_lookup", async () => {
    for (const auth of [
      null,
      basic("vmcp-tools", "wrong"),
      basic("other", SECRET),
    ]) {
      const res = await exchange(asUser(await token(U1)), auth);
      expect(res.status).toBe(401);
      expect(await json(res)).toEqual({ error: "invalid_client" });
    }
    expect(findActiveMcpToken).not.toHaveBeenCalled();
  });

  test("unknown_audience_is_400_invalid_target", async () => {
    const res = await exchange(
      asUser(await token(U1), "urn:open-cowork:upstream:jira"),
    );
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ error: "invalid_target" });
  });

  test("inactive_subject_token_is_400_invalid_grant", async () => {
    await grant();
    await connect(U1);
    expect(
      await json(await exchange(asUser(`ocw_m_${"a".repeat(43)}`))),
    ).toEqual({ error: "invalid_grant" });
    const t = await token(U1);
    await db.kysely
      .deleteFrom("app.user_groups")
      .where("user_id", "=", U1)
      .execute();
    expect(await json(await exchange(asUser(t)))).toEqual({
      error: "invalid_grant",
    });
  });

  test("not_connected_or_reconnect_required_is_400_invalid_grant", async () => {
    await grant();
    expect(await json(await exchange(asUser(await token(U1))))).toEqual({
      error: "invalid_grant",
    });
    await connect(U1);
    await db.kysely
      .updateTable("app.upstream_connections")
      .set({ status: "reconnect_required" })
      .execute();
    expect(await json(await exchange(asUser(await token(U1))))).toEqual({
      error: "invalid_grant",
    });
  });

  test("not_connected_writes_no_audit_row", async () => {
    await grant();
    const before = await db.kysely
      .selectFrom("app.audit_log")
      .select("seq")
      .execute();
    await exchange(asUser(await token(U1)));
    const after = await db.kysely
      .selectFrom("app.audit_log")
      .select("seq")
      .execute();
    expect(after.length).toBe(before.length);
  });

  test("denials_audit_at_most_once_per_user_provider_hour", async () => {
    // Its own user: audit_log is append-only, and a denial from another test would be deduplicated.
    await seedUser(db, U3);
    await connect(U3);
    const count = async () =>
      (
        await db.kysely
          .selectFrom("app.audit_log")
          .selectAll()
          .where("action", "=", "upstream.exchange_denied")
          .where("target_id", "=", U3)
          .execute()
      ).length;
    const before = await count();
    const t = await token(U3);
    await exchange(asUser(t));
    await exchange(asUser(t));
    expect((await count()) - before).toBe(1);
    const row = await db.kysely
      .selectFrom("app.audit_log")
      .selectAll()
      .where("action", "=", "upstream.exchange_denied")
      .orderBy("seq", "desc")
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ actor_kind: "system", target_id: U3 });
  });

  test("no_grant_on_provider_backends_is_400_invalid_grant", async () => {
    await connect(U1);
    expect(await json(await exchange(asUser(await token(U1))))).toEqual({
      error: "invalid_grant",
    });
    await db.kysely
      .insertInto("app.mcp_grants")
      .values({
        subject_type: "all",
        subject: null,
        backend: "linear",
        tool: null,
        effect: "permit",
        actions: ["call"],
        conditions: JSON.stringify({ clientKind: "automation" }),
        created_by: "admin",
      })
      .execute();
    expect(await json(await exchange(asUser(await token(U1))))).toEqual({
      error: "invalid_grant",
    });
  });

  test("disabled_provider_is_400_invalid_grant", async () => {
    await grant();
    await connect(U1);
    const t = await token(U1);
    expect((await exchange(asUser(t))).status).toBe(200);
    await db.kysely
      .updateTable("app.upstream_providers")
      .set({ enabled: false })
      .where("id", "=", "linear")
      .execute();
    expect(await json(await exchange(asUser(t)))).toEqual({
      error: "invalid_grant",
    });
  });

  test("automation_without_opt_in_is_invalid_grant", async () => {
    await grant();
    await connect(U1);
    const t = await token(U1, "automation");
    expect(await json(await exchange(asUser(t)))).toEqual({
      error: "invalid_grant",
    });
    await setAutomationOptIn(db, U1, "linear", true);
    expect((await exchange(asUser(t))).status).toBe(200);
  });

  test("workspace_token_acts_as_user", async () => {
    await grant();
    await connect(U1);
    expect(
      (await json(await exchange(asUser(await token(U1, "workspace")))))
        .access_token,
    ).toBe(`linear-${U1}`);
  });

  test("an_artifact_token_acts_as_its_viewer_without_the_automation_opt_in", async () => {
    await connect(U1);
    const t = await token(U1, "artifact");
    expect(await json(await exchange(asUser(t)))).toEqual({
      error: "invalid_grant",
    });
    await grant();
    expect((await json(await exchange(asUser(t)))).access_token).toBe(
      `linear-${U1}`,
    );
  });

  test("the_token_exchange_refuses_a_page_credential_for_vendors_and_our_backends_but_not_the_helper", async () => {
    await grant();
    await connect(U1);
    await createDesktopSessionRow(db, U1);
    const session = await db.kysely
      .selectFrom("app.sessions_desktop")
      .select(["id", "expires_at"])
      .where("user_id", "=", U1)
      .executeTakeFirstOrThrow();
    const t = (await mintAppHostToken(db, U1, session.id, session.expires_at))
      .token;
    for (const audience of [
      "urn:open-cowork:upstream:linear",
      REMOTE_SESSION_AUDIENCE,
      COWORK_FILES_AUDIENCE,
      MEMBER_TOOLS_AUDIENCE,
    ]) {
      const res = await exchange({ ...asUser(t), audience });
      expect([audience, res.status, await json(res)]).toEqual([
        audience,
        400,
        { error: "invalid_grant" },
      ]);
    }
    const helper = await exchange({ ...asUser(t), audience: HELPER_AUDIENCE });
    expect((await json(helper)).access_token).toBe(t);
  });

  test("client_credentials_probe_returns_non_secret_probe_token", async () => {
    for (const extra of [
      {},
      { audience: "urn:open-cowork:upstream:linear" },
    ] as Record<string, string>[]) {
      const res = await exchange({
        grant_type: "client_credentials",
        ...extra,
      });
      expect(res.status).toBe(200);
      expect(await json(res)).toEqual({
        access_token: "ocw-probe",
        token_type: "Bearer",
        expires_in: 60,
      });
    }
    expect(
      (
        await exchange(
          { grant_type: "client_credentials" },
          basic("vmcp-tools", "wrong"),
        )
      ).status,
    ).toBe(401);
  });

  test("responses_are_no_store", async () => {
    for (const res of [
      await exchange({ grant_type: "client_credentials" }),
      await exchange(asUser("x"), null),
    ]) {
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
  });

  test("internal_app_serves_nothing_else", async () => {
    const res = await request(app(), "GET", "/v1/me", { host: HOST });
    expect(res.status).toBe(404);
    expect(await json(res)).toEqual({ error: "not_found" });
  });

  test("exchange_writes_no_token_to_logs", async () => {
    await grant();
    await connect(U1, "linear-secret-access");
    const t = await token(U1);
    await exchange(asUser(t));
    expect(logs.join("\n")).not.toMatch(/linear-secret-access|ocw_m_/);
  });

  test("token_route_absent_without_exchange_secret", async () => {
    const a = app(null);
    const res = await request(a, "POST", "/oauth/token", {
      host: HOST,
      form: { grant_type: "client_credentials" },
    });
    expect(res.status).toBe(404);
    expect(await json(res)).toEqual({ error: "not_found" });
    const helper = await request(a, "POST", "/mcp/helper", {
      host: HOST,
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(helper.status).toBe(200);
  });

  test("sts_echoes_a_desktop_token_for_the_remote_session_audience", async () => {
    const t = await token(U1);
    const res = await exchange(asUser(t, REMOTE_SESSION_AUDIENCE));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await json(res)).toEqual({
      access_token: t,
      issued_token_type: URN_ACCESS,
      token_type: "Bearer",
      expires_in: 300,
    });
    // A token near its end lends no more than it has left.
    const late = await mintMcpToken(db, {
      userId: U1,
      clientKind: "desktop",
      subjectRef: null,
      scopes: ["mcp:read"],
      now: new Date(Date.now() - MCP_TOKEN_TTL_MS + 100_000),
    });
    const left = (
      await json(await exchange(asUser(late.token, REMOTE_SESSION_AUDIENCE)))
    ).expires_in;
    expect(left).toBeGreaterThan(90);
    expect(left).toBeLessThanOrEqual(100);
    expect(logs.join("\n")).not.toMatch(/ocw_m_/);
  });

  test("sts_echoes_a_desktop_token_for_the_cowork_files_audience", async () => {
    expect(COWORK_FILES_AUDIENCE).toBe("urn:open-cowork:cowork-files");
    const t = await token(U1);
    expect(
      await json(await exchange(asUser(t, COWORK_FILES_AUDIENCE))),
    ).toMatchObject({ access_token: t, expires_in: 300 });
  });

  test("sts_echoes_every_member_kind", async () => {
    await seedModelKey(db, U1);
    for (const audience of [REMOTE_SESSION_AUDIENCE, COWORK_FILES_AUDIENCE]) {
      for (const t of [
        await token(U1, "workspace"),
        await token(U1, "automation"),
        (await mintCliToken(db, U1)).token,
      ]) {
        const res = await exchange(asUser(t, audience));
        expect(res.status).toBe(200);
        const body = await json(res);
        expect(body.access_token).toBe(t);
        expect(body.expires_in).toBeLessThanOrEqual(300);
      }
    }
  });

  test("sts_echoes_desktop_and_automation_tokens_for_member_tools", async () => {
    expect(MEMBER_TOOLS_AUDIENCE).toBe("urn:open-cowork:member-tools");
    for (const t of [await token(U1), await token(U1, "automation")]) {
      const res = await exchange(asUser(t, MEMBER_TOOLS_AUDIENCE));
      expect(res.status).toBe(200);
      expect(await json(res)).toMatchObject({ access_token: t });
    }
  });

  test("sts_still_refuses_dead_tokens_and_the_probe", async () => {
    await seedModelKey(db, U1);
    const revoked = await mintMcpToken(db, {
      userId: U1,
      clientKind: "desktop",
      subjectRef: null,
      scopes: ["mcp:read"],
    });
    await revokeMcpToken(db, revoked.tokenId);
    const cli = (await mintCliToken(db, U1)).token;
    await db.kysely
      .updateTable("app.llm_keys")
      .set({ status: "revoked", revoked_at: new Date() })
      .where("user_id", "=", U1)
      .execute();
    for (const audience of [
      REMOTE_SESSION_AUDIENCE,
      COWORK_FILES_AUDIENCE,
      MEMBER_TOOLS_AUDIENCE,
    ]) {
      for (const t of [
        "ocw-probe",
        revoked.token,
        cli,
        canaryToken(config.keyring, Date.now()),
      ]) {
        const res = await exchange(asUser(t, audience));
        expect(res.status).toBe(400);
        expect(await json(res)).toEqual({ error: "invalid_grant" });
      }
    }
  });

  // A refusal here would hide the helper, and with it the composite tools, from that caller.
  test("sts_echoes_any_token_to_the_helper_without_a_database_read", async () => {
    const unread = {
      ...db,
      get kysely(): never {
        throw new Error("read");
      },
    };
    for (const memberSkills of [true, false]) {
      const cfg = withMcp(config);
      const a = internalApp(
        makeTestDeps({
          db: unread,
          config: { ...cfg, mcp: cfg.mcp && { ...cfg.mcp, memberSkills } },
        }),
      );
      for (const t of [
        canaryToken(config.keyring, Date.now()),
        `ocw_m_${"a".repeat(43)}`,
        "ocw-probe",
      ]) {
        const res = await exchange(asUser(t, HELPER_AUDIENCE), undefined, a);
        expect(res.status).toBe(200);
        expect(await json(res)).toEqual({
          access_token: t,
          issued_token_type: URN_ACCESS,
          token_type: "Bearer",
          expires_in: 300,
        });
      }
    }
  });

  test("sts_refuses_a_non_member", async () => {
    await seedUser(db, U3, { groups: [] });
    const res = await exchange(
      asUser(await token(U3), REMOTE_SESSION_AUDIENCE),
    );
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ error: "invalid_grant" });
  });

  test("sts_other_audiences_still_reach_upstream", async () => {
    await grant();
    await connect(U1);
    const body = await json(await exchange(asUser(await token(U1))));
    expect(body.access_token).toBe(`linear-${U1}`);
  });
});
