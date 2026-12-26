import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { Config } from "@open-cowork/core";
import { beforeEach, expect, test, vi } from "vitest";
import { createApp } from "../http/app.js";
import { endAccess } from "../identity/access.js";
import { seedPolicy } from "../testing/fake-vmcp.js";
import {
  seedDesktopSession,
  seedModelKey,
  seedUser,
  U1,
  U2,
} from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps, request } from "../testing/kit.js";
import {
  ARTIFACT_READ_ONLY,
  compilePolicy,
  SKILL_CANARY_ONLY,
  SKILL_CANARY_ONLY_PREVIOUS,
} from "./cedar/compile.js";
import { introspectionResponse } from "./introspect-route.js";
import {
  appliedCedar,
  artifactForbidIsLive,
  grantableBackends,
} from "./policy/versions.js";
import {
  CANARY_CLIENT_ID,
  canaryToken,
  findActiveMcpToken,
  mintAppHostToken,
  mintCliToken,
  mintDesktopToken,
  mintMcpToken,
} from "./tokens.js";

vi.mock("./policy/versions.js", async (importOriginal) => {
  const m = await importOriginal<typeof import("./policy/versions.js")>();
  return {
    ...m,
    appliedCedar: vi.fn(m.appliedCedar),
    artifactForbidIsLive: vi.fn(m.artifactForbidIsLive),
    grantableBackends: vi.fn(m.grantableBackends),
  };
});

vi.mock("./tokens.js", async (importOriginal) => {
  const m = await importOriginal<typeof import("./tokens.js")>();
  return { ...m, findActiveMcpToken: vi.fn(m.findActiveMcpToken) };
});

const CLUSTER = "open-cowork.open-cowork.svc.cluster.local:8080";
const SECRET = "intro-secret-with:colon+plus%";
const T0 = new Date("2026-12-08T12:00:00Z");
const MIN = 60_000;
const at = (ms: number) => new Date(T0.getTime() + ms);
const BOTH = ["mcp:read", "mcp:write"] as const;

const basic = (id: string, secret: string) =>
  `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}`;

const withMcp = (config: Config): Config => ({
  ...config,
  mcp: {
    introspection: { clientId: "vmcp-tools", clientSecret: SECRET },
    namespace: "mcp",
    policyName: "mcp-policy",
    vmcpName: "tools",
    internalPort: 8081,
  },
});

forEachServerEngine("POST /oauth/introspect", ({ db, config, app }) => {
  const cfg = () => withMcp(config);
  const mcpApp = () => createApp(makeTestDeps({ db, config: cfg() }));
  const BASE = () => new URL(config.publicUrl).origin;

  const introspect = async (
    token: string,
    auth = basic("vmcp-tools", SECRET),
    // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
  ): Promise<any> => {
    const res = await request(mcpApp(), "POST", "/oauth/introspect", {
      host: CLUSTER,
      form: { token, token_type_hint: "access_token" },
      headers: { authorization: auth },
    });
    return res.json();
  };

  const setGroups = async (userId: string, groups: string[]) => {
    await db.kysely
      .deleteFrom("app.user_groups")
      .where("user_id", "=", userId)
      .execute();
    await db.kysely
      .insertInto("app.groups")
      .values(groups.map((name) => ({ name, friendly_name: name })))
      .onConflict((oc) => oc.column("name").doNothing())
      .execute();
    await db.kysely
      .insertInto("app.user_groups")
      .values(groups.map((group_name) => ({ user_id: userId, group_name })))
      .execute();
  };

  const expiresOf = async (tokenId: string) =>
    await db.kysely
      .selectFrom("app.mcp_tokens")
      .select(["expires_at", "revoked_at"])
      .where("id", "=", tokenId)
      .executeTakeFirstOrThrow();

  beforeEach(async () => {
    await db.kysely.deleteFrom("app.mcp_tokens").execute();
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    await seedModelKey(db, U1);
    await seedUser(db, U2);
    await seedModelKey(db, U2);
    await db.kysely.deleteFrom("app.mcp_policy_versions").execute();
    vi.mocked(findActiveMcpToken).mockClear();
    vi.mocked(appliedCedar).mockClear();
    vi.mocked(artifactForbidIsLive).mockClear();
    vi.mocked(grantableBackends).mockClear();
  });

  test("introspect_active_returns_spec_fields_and_live_groups", async () => {
    const { token } = await mintMcpToken(db, {
      userId: U1,
      clientKind: "desktop",
      subjectRef: null,
      scopes: [...BOTH],
    });
    await setGroups(U1, ["cowork_users", "Domain Admins"]);
    const body = await introspect(token);
    expect(body).toMatchObject({
      active: true,
      sub: U1,
      iss: BASE(),
      aud: `${BASE()}/mcp/agent/connections/tools`,
      client_id: "openwork-desktop",
      scope: "mcp:read mcp:write",
      email: `${U1}@x.test`,
      name: U1,
    });
    expect(typeof body.exp).toBe("number");
    expect(typeof body.iat).toBe("number");
    expect(body.groups).toEqual(["Domain Admins", "cowork_users"].sort());
    await setGroups(U1, ["cowork_users", "eng"]);
    expect((await introspect(token)).groups).toEqual(["cowork_users", "eng"]);
  });

  test("introspect_iss_has_no_trailing_slash", async () => {
    const { token } = await mintMcpToken(db, {
      userId: U1,
      clientKind: "cli",
      subjectRef: null,
      scopes: [...BOTH],
    });
    const slashed = { ...cfg(), publicUrl: `${config.publicUrl}/` };
    const body = await introspectionResponse(db, slashed, token);
    if (!body.active) throw new Error("inactive");
    expect(body.iss).toBe(BASE());
    expect(body.aud).toBe(`${BASE()}/mcp/agent/connections/tools`);
    expect(body.aud).not.toContain("//mcp");
  });

  test("introspect_inactive_when_user_left_cowork_users", async () => {
    const { token } = await mintCliToken(db, U1);
    await setGroups(U1, ["eng"]);
    expect(await introspect(token)).toEqual({ active: false });
  });

  test("introspect_inactive_when_user_disabled_or_deleted", async () => {
    const a = await mintCliToken(db, U1);
    await db.kysely
      .updateTable("app.users")
      .set({ status: "disabled" })
      .where("id", "=", U1)
      .execute();
    expect(await introspect(a.token)).toEqual({ active: false });
    const b = await mintCliToken(db, U2);
    await db.kysely
      .deleteFrom("app.user_groups")
      .where("user_id", "=", U2)
      .execute();
    await db.kysely.deleteFrom("app.users").where("id", "=", U2).execute();
    expect(await introspect(b.token)).toEqual({ active: false });
  });

  test("introspect_inactive_for_unknown_revoked_or_expired", async () => {
    expect(await introspect(`ocw_m_${"a".repeat(43)}`)).toEqual({
      active: false,
    });
    expect(await introspect("garbage")).toEqual({ active: false });
    const r = await mintCliToken(db, U1);
    await db.kysely
      .updateTable("app.mcp_tokens")
      .set({ revoked_at: new Date() })
      .where("id", "=", r.tokenId)
      .execute();
    expect(await introspect(r.token)).toEqual({ active: false });
    const old = await mintCliToken(
      db,
      U1,
      new Date(Date.now() - 73 * 3600_000),
    );
    expect(await introspect(old.token)).toEqual({ active: false });
  });

  test("canary_token_is_active_for_its_hour_and_the_next_only", async () => {
    const keyring = cfg().keyring;
    const token = canaryToken(keyring, T0.getTime());
    expect(token).toMatch(/^ocw_m_[A-Za-z0-9_-]{43}$/);
    const ask = (t: string, ms: number, c = cfg()) =>
      introspectionResponse(db, c, t, at(ms));
    const exp = T0.getTime() / 1000 + 7200;
    expect(await ask(token, 0)).toEqual({
      active: true,
      sub: CANARY_CLIENT_ID,
      client_id: CANARY_CLIENT_ID,
      iss: BASE(),
      aud: `${BASE()}/mcp/agent/connections/tools`,
      scope: "mcp:read",
      groups: [],
      iat: T0.getTime() / 1000,
      exp,
    });
    expect(CANARY_CLIENT_ID).toBe("open-cowork-canary");
    // Its own hour and the next one, then nothing.
    expect((await ask(token, 120 * MIN - 1)).active).toBe(true);
    expect(await ask(token, 120 * MIN)).toEqual({ active: false });
    expect(await ask(token, -1)).toEqual({ active: false });
    // No row, no user, no lookup that touches one.
    expect(
      await db.kysely.selectFrom("app.mcp_tokens").select("id").execute(),
    ).toEqual([]);
  });

  test("canary_token_dies_when_a_new_key_is_prepended", async () => {
    const old = cfg().keyring;
    const token = canaryToken(old, T0.getTime());
    const rotated = {
      ...cfg(),
      keyring: {
        current: "k2",
        keys: new Map([["k2", Buffer.alloc(32, 2)], ...old.keys]),
      },
    };
    expect(await introspectionResponse(db, rotated, token, T0)).toEqual({
      active: false,
    });
    const fresh = canaryToken(rotated.keyring, T0.getTime());
    expect(fresh).not.toBe(token);
    expect((await introspectionResponse(db, rotated, fresh, T0)).active).toBe(
      true,
    );
    const foreign = {
      ...cfg(),
      keyring: { current: "k9", keys: new Map([["k9", Buffer.alloc(32, 9)]]) },
    };
    expect(await introspectionResponse(db, foreign, token, T0)).toEqual({
      active: false,
    });
    // Tampered: every other last character.
    const last = token.at(-1);
    const tampered = `${token.slice(0, -1)}${last === "A" ? "B" : "A"}`;
    expect(await introspectionResponse(db, cfg(), tampered, T0)).toEqual({
      active: false,
    });
    // The HMAC key is derived, never the raw keyring key.
    const raw = createHmac("sha256", old.keys.get(old.current) as Buffer)
      .update(`skill-canary:${T0.getTime() / 3_600_000}`)
      .digest("base64url");
    expect(token).not.toBe(`ocw_m_${raw}`);
  });

  const applied = (text: string, when: Date) =>
    db.kysely
      .insertInto("app.mcp_policy_versions")
      .values({
        cedar_text: text,
        sha256: Buffer.alloc(32),
        status: "applied",
        applied_at: when,
        created_by: "admin",
      })
      .execute();
  const canaryActive = async () =>
    (
      await introspectionResponse(
        db,
        cfg(),
        canaryToken(cfg().keyring, T0.getTime()),
        T0,
      )
    ).active;

  test("canary_active_under_the_current_forbid", async () => {
    await applied(compilePolicy([], []).text, T0);
    expect(await canaryActive()).toBe(true);
  });

  test("canary_active_under_the_previous_forbid", async () => {
    const { text } = compilePolicy([], []);
    const released = text.replace(
      SKILL_CANARY_ONLY,
      SKILL_CANARY_ONLY_PREVIOUS,
    );
    expect(released).not.toBe(text);
    await applied(released, T0);
    expect(await canaryActive()).toBe(true);
  });

  test("canary_inactive_without_either_forbid", async () => {
    const withoutForbid = compilePolicy([], [])
      .policies.filter((p) => !p.startsWith('@id("skill-canary-only")'))
      .join("\n");
    // A rollback to a version published before the forbid existed.
    await applied(withoutForbid, T0);
    expect(await canaryActive()).toBe(false);
    expect(findActiveMcpToken).toHaveBeenCalledTimes(1);
  });

  test("canary_inactive_under_a_looser_forbid", async () => {
    const { text } = compilePolicy([], []);
    const looser = text.replace(
      'resource.uri == "skill://index.json"',
      'resource.uri like "*"',
    );
    expect(looser).not.toBe(text);
    await applied(looser, T0);
    expect(await canaryActive()).toBe(false);
  });

  test("member_tokens_never_read_the_policy", async () => {
    const { token } = await mintCliToken(db, U1);
    expect((await introspect(token)).active).toBe(true);
    expect(await introspect(`ocw_m_${"a".repeat(43)}`)).toEqual({
      active: false,
    });
    expect(appliedCedar).not.toHaveBeenCalled();
    expect(artifactForbidIsLive).not.toHaveBeenCalled();
  });

  test("canary_token_through_the_route", async () => {
    const body = await introspect(canaryToken(cfg().keyring, Date.now()));
    expect(body).toMatchObject({
      active: true,
      sub: CANARY_CLIENT_ID,
      client_id: CANARY_CLIENT_ID,
      groups: [],
    });
    expect(body.email).toBeUndefined();
  });

  test("introspect_rejects_bad_client_auth_without_lookup", async () => {
    const { token } = await mintCliToken(db, U1);
    for (const auth of [
      undefined,
      basic("vmcp-tools", "wrong"),
      basic("other", SECRET),
      "Bearer x",
    ]) {
      const res = await request(mcpApp(), "POST", "/oauth/introspect", {
        host: CLUSTER,
        form: { token },
        ...(auth !== undefined && { headers: { authorization: auth } }),
      });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "invalid_client" });
      expect(res.headers.get("www-authenticate")).toBe(
        'Basic realm="open-cowork"',
      );
    }
    expect(findActiveMcpToken).not.toHaveBeenCalled();
    expect((await introspect(token)).active).toBe(true);
  });

  test("introspect_without_mcp_config_is_401_invalid_client", async () => {
    const { token } = await mintCliToken(db, U1);
    const res = await request(app, "POST", "/oauth/introspect", {
      host: CLUSTER,
      form: { token },
      headers: { authorization: basic("vmcp-tools", SECRET) },
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid_client" });
  });

  test("introspect_workload_client_ids", async () => {
    const cli = await mintCliToken(db, U1);
    const ws = await mintMcpToken(db, {
      userId: U1,
      clientKind: "workspace",
      subjectRef: U1,
      scopes: [...BOTH],
    });
    const auto = await mintMcpToken(db, {
      userId: U1,
      clientKind: "automation",
      subjectRef: "a1",
      scopes: [...BOTH],
    });
    expect((await introspect(cli.token)).client_id).toBe("opencode-cli");
    expect((await introspect(ws.token)).client_id).toBe(`workspace:${U1}`);
    const a = await introspect(auto.token);
    expect(a.client_id).toBe("automation:a1");
    expect(a.sub).toBe(U1);
  });

  test("an_artifact_token_is_active_as_its_viewer_without_blocks", async () => {
    const mint = (created: Date) =>
      mintMcpToken(db, {
        userId: U1,
        clientKind: "artifact",
        subjectRef: null,
        scopes: ["mcp:read"],
        now: created,
        ttlMs: 15_000,
      });
    await seedPolicy(db);
    const older = await mint(T0);
    const { token } = await mint(at(1000));
    vi.mocked(grantableBackends).mockClear();
    expect(
      await introspectionResponse(db, cfg(), token, at(2000)),
    ).toMatchObject({
      active: true,
      sub: U1,
      client_id: `artifact:${U1}`,
      scope: "mcp:read",
    });
    expect(grantableBackends).not.toHaveBeenCalled();
    // Two runs at once: the second's first use must not shorten the first.
    expect((await expiresOf(older.tokenId)).expires_at.getTime()).toBe(
      at(15_000).getTime(),
    );
    expect(await introspectionResponse(db, cfg(), token, at(16_000))).toEqual({
      active: false,
    });
  });

  test("an_artifact_token_dies_when_its_forbid_is_not_in_force", async () => {
    const { policies, text } = compilePolicy([], []);
    const without = policies.filter((p) => p !== ARTIFACT_READ_ONLY).join("\n");
    const { token } = await mintMcpToken(db, {
      userId: U1,
      clientKind: "artifact",
      subjectRef: null,
      scopes: ["mcp:read"],
      now: T0,
      ttlMs: 15_000,
    });
    const active = async () =>
      (await introspectionResponse(db, cfg(), token, at(1000))).active;
    expect(await active()).toBe(false);
    await seedPolicy(db, text, "applied", T0);
    expect(await active()).toBe(true);
    // vMCP runs a policy up to two minutes before its row is applied.
    await seedPolicy(db, text, "pending");
    expect(await active()).toBe(true);
    await seedPolicy(db, without, "pending");
    expect(await active()).toBe(false);
    await db.kysely.deleteFrom("app.mcp_policy_versions").execute();
    await seedPolicy(db, text, "applied", T0);
    await seedPolicy(db, without, "applied", at(500));
    expect(await active()).toBe(false);
  });

  const BOARD = { backend: "board", uri: "ui://board/v.html" };
  const pagePolicy = () => compilePolicy([], ["board"], [BOARD]);
  const liveSession = async (expires = at(60 * MIN)) =>
    (
      await db.kysely
        .insertInto("app.sessions_desktop")
        .values({
          sha256: randomBytes(32),
          user_id: U1,
          org_id: config.org.id,
          via: "handoff",
          created_at: T0,
          last_used_at: T0,
          expires_at: expires,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

  test("introspection_is_inactive_until_the_forbid_is_live", async () => {
    const session = await liveSession();
    const { token } = await mintAppHostToken(db, U1, session, at(60 * MIN), T0);
    const answer = () => introspectionResponse(db, cfg(), token, at(1000));
    expect((await answer()).active).toBe(false);
    // Published with no page: the policy has no such forbid.
    await seedPolicy(db, compilePolicy([], []).text, "applied", T0);
    expect((await answer()).active).toBe(false);
    await seedPolicy(db, pagePolicy().text, "applied", at(500));
    expect(await answer()).toMatchObject({
      active: true,
      sub: U1,
      client_id: `app-host:${U1}`,
      scope: "mcp:read",
    });
    await seedPolicy(db, compilePolicy([], []).text, "pending");
    expect((await answer()).active).toBe(false);
  });

  test("a_page_credential_is_dead_when_the_session_or_the_access_ends", async () => {
    const live = async (token: string, now = at(1000)) =>
      (await findActiveMcpToken(db, token, now)) !== null;
    const mint = async (session: string) =>
      (await mintAppHostToken(db, U1, session, at(60 * MIN), T0)).token;
    const revoked = await liveSession();
    const swept = await liveSession();
    const kept = await liveSession();
    const [a, b, c] = [
      await mint(revoked),
      await mint(swept),
      await mint(kept),
    ];
    expect([await live(a), await live(b), await live(c)]).toEqual([
      true,
      true,
      true,
    ]);
    await db.kysely
      .updateTable("app.sessions_desktop")
      .set({ revoked_at: T0 })
      .where("id", "=", revoked)
      .execute();
    await db.kysely
      .deleteFrom("app.sessions_desktop")
      .where("id", "=", swept)
      .execute();
    expect([await live(a), await live(b), await live(c)]).toEqual([
      false,
      false,
      true,
    ]);
    // It ends with the expiry it was given, though the session slides on.
    await db.kysely
      .updateTable("app.sessions_desktop")
      .set({ expires_at: at(600 * MIN) })
      .where("id", "=", kept)
      .execute();
    expect(await live(c, at(59 * MIN))).toBe(true);
    expect(await live(c, at(61 * MIN))).toBe(false);
    await endAccess(makeTestDeps({ db, config: cfg() }), U1, "removed");
    expect(await live(c)).toBe(false);
  });

  test("a_newer_page_credential_does_not_shorten_an_older_one", async () => {
    await seedPolicy(db, pagePolicy().text, "applied", T0);
    const session = await liveSession();
    const mint = (now: Date) =>
      mintAppHostToken(db, U1, session, at(60 * MIN), now);
    const older = await mint(T0);
    const newer = await mint(at(1000));
    expect(
      (await introspectionResponse(db, cfg(), newer.token, at(2000))).active,
    ).toBe(true);
    expect((await expiresOf(older.tokenId)).expires_at).toEqual(at(60 * MIN));
  });

  test("jwks_is_empty_key_set", async () => {
    const res = await request(app, "GET", "/oauth/jwks", { host: CLUSTER });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ keys: [] });
  });

  test("desktop_successor_first_use_bounds_older_same_session", async () => {
    const A = await seedDesktopSession(db, U1);
    const t1 = await mintDesktopToken(db, U1, A, [...BOTH], T0);
    const t2 = await mintDesktopToken(db, U1, A, [...BOTH], at(1000));
    const t3 = await mintDesktopToken(
      db,
      U1,
      await seedDesktopSession(db, U1),
      [...BOTH],
      at(2000),
    );
    expect(
      (await introspectionResponse(db, cfg(), t1.token, at(16 * MIN))).active,
    ).toBe(true);
    await introspectionResponse(db, cfg(), t2.token, at(3000));
    expect(
      (await introspectionResponse(db, cfg(), t1.token, at(16 * MIN))).active,
    ).toBe(false);
    const r1 = await expiresOf(t1.tokenId);
    expect(r1.expires_at.getTime()).toBe(at(3000 + 15 * MIN).getTime());
    expect(r1.revoked_at).toBeNull();
    expect(
      (await introspectionResponse(db, cfg(), t2.token, at(16 * MIN))).active,
    ).toBe(true);
    expect(
      (await introspectionResponse(db, cfg(), t3.token, at(16 * MIN))).active,
    ).toBe(true);
  });

  test("older_token_survives_when_successor_never_used", async () => {
    const A = await seedDesktopSession(db, U1);
    const t1 = await mintDesktopToken(db, U1, A, [...BOTH], T0);
    await mintDesktopToken(db, U1, A, [...BOTH], at(1000));
    await introspectionResponse(db, cfg(), t1.token, at(2000));
    expect(
      (await introspectionResponse(db, cfg(), t1.token, at(71 * 60 * MIN)))
        .active,
    ).toBe(true);
  });

  test("cap_runs_once_per_token", async () => {
    const A = await seedDesktopSession(db, U1);
    const t1 = await mintDesktopToken(db, U1, A, [...BOTH], T0);
    const t2 = await mintDesktopToken(db, U1, A, [...BOTH], at(1000));
    await introspectionResponse(db, cfg(), t2.token, at(2000));
    await introspectionResponse(db, cfg(), t2.token, at(2000 + 2 * MIN));
    expect((await expiresOf(t1.tokenId)).expires_at.getTime()).toBe(
      at(2000 + 15 * MIN).getTime(),
    );
  });

  test("first_use_bound_skips_cli_workload_and_other_users", async () => {
    const A = await seedDesktopSession(db, U1);
    const cli = await mintMcpToken(db, {
      userId: U1,
      clientKind: "cli",
      subjectRef: A,
      scopes: [...BOTH],
      now: T0,
    });
    const ws = await mintMcpToken(db, {
      userId: U1,
      clientKind: "workspace",
      subjectRef: A,
      scopes: [...BOTH],
      now: T0,
    });
    const other = await mintDesktopToken(db, U2, A, [...BOTH], T0);
    const before = await Promise.all(
      [cli, ws, other].map((t) => expiresOf(t.tokenId)),
    );
    const t2 = await mintDesktopToken(db, U1, A, [...BOTH], at(1000));
    await introspectionResponse(db, cfg(), t2.token, at(2000));
    const after = await Promise.all(
      [cli, ws, other].map((t) => expiresOf(t.tokenId)),
    );
    expect(after.map((r) => r.expires_at.getTime())).toEqual(
      before.map((r) => r.expires_at.getTime()),
    );
  });

  test("agent_token_scope_carries_its_blocks", async () => {
    await db.kysely.deleteFrom("app.mcp_backends").execute();
    await db.kysely
      .insertInto("app.mcp_backends")
      .values({
        id: "context7",
        kind: "entry",
        cr_name: "context7",
        title: "Context7",
      })
      .execute();
    await db.kysely
      .insertInto("app.orgs")
      .values({ id: config.org.id, slug: config.org.slug, name: "Org" })
      .onConflict((oc) => oc.doNothing())
      .execute();
    const agentId = randomUUID();
    await db.kysely
      .insertInto("app.personal_agents")
      .values({
        id: agentId,
        org_id: config.org.id,
        user_id: U1,
        name: "A",
        brief: "B",
        tool_policy: JSON.stringify({
          connections: {},
          tools: { context7: { "query-docs": "block" } },
        }),
      })
      .execute();
    const turn = await mintMcpToken(db, {
      userId: U1,
      clientKind: "automation",
      subjectRef: agentId,
      scopes: [...BOTH],
    });
    expect((await introspect(turn.token)).scope).toBe(
      "mcp:read mcp:write context7_query-docs",
    );
    vi.mocked(grantableBackends).mockClear();
    const cli = await mintCliToken(db, U1);
    expect((await introspect(cli.token)).scope).toBe("mcp:read mcp:write");
    // A routine with no agent is an automation token too, but it has no blocks to compute.
    const plain = await mintMcpToken(db, {
      userId: U1,
      clientKind: "automation",
      subjectRef: randomUUID(),
      scopes: [...BOTH],
    });
    expect((await introspect(plain.token)).scope).toBe("mcp:read mcp:write");
    expect(grantableBackends).not.toHaveBeenCalled();
  });
});
