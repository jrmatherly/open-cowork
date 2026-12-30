import { randomUUID } from "node:crypto";
import { hashToken, mintToken } from "@open-cowork/core";
import { beforeEach, expect, test } from "vitest";
import type { ServerDeps } from "../deps.js";
import { STOCK_CAPABILITIES } from "../testing/fake-runner.js";
import { seedDesktopSession, seedUser, U1 } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import { holdToken, mintRunnerToken, runnerCaller } from "./tokens.js";

const MINUTE = 60_000;

forEachServerEngine("runner tokens", ({ db, deps: kit, config, clock }) => {
  let deps: ServerDeps;
  let sessionId: string;
  let runner: Parameters<typeof mintRunnerToken>[1];
  const org = randomUUID();

  beforeEach(async () => {
    deps = {
      ...kit,
      config: { ...config, desktopRunners: true, desktopAutomations: true },
    };
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    sessionId = await seedDesktopSession(db, U1);
    const { id } = await db.kysely
      .insertInto("app.desktop_runners")
      .values({
        user_id: U1,
        runner_ref: "desktop-runner-1",
        session_id: sessionId,
        capabilities: STOCK_CAPABILITIES,
        platform: "darwin",
        app_version: "0.18.82",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    runner = {
      id,
      userId: U1,
      orgId: org,
      runnerRef: "desktop-runner-1",
      capabilities: STOCK_CAPABILITIES,
    };
  });

  const mint = async () => (await mintRunnerToken(deps, runner)).token;
  const headOf = (token: string) =>
    JSON.parse(
      Buffer.from(token.split(".")[0] as string, "base64url").toString(),
    );

  test("the_head_carries_v2_and_the_seven_claims", async () => {
    const { token, expiresAt } = await mintRunnerToken(deps, runner);
    expect(headOf(token)).toEqual({
      v: 2,
      a: config.publicUrl,
      o: org,
      m: U1,
      r: "desktop-runner-1",
      c: [
        "remote_session_control_v1",
        "remote_session_recovery_v1",
        "remote_session_choice_v1",
      ],
      e: expiresAt,
    });
    expect(expiresAt).toBe(clock.now() + 60 * MINUTE);
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.ocw_r_[A-Za-z0-9_-]{43}$/);
  });

  test("only_the_hash_of_the_whole_token_is_stored", async () => {
    const token = await mint();
    const rows = await db.kysely
      .selectFrom("app.runner_tokens")
      .selectAll()
      .execute();
    expect(rows).toHaveLength(1);
    expect(Buffer.from(rows[0]?.sha256 as Buffer)).toEqual(hashToken(token));
    const audit = await db.kysely
      .selectFrom("app.audit_log")
      .selectAll()
      .where("action", "=", "desktop_runner.token")
      .where("target_id", "=", runner.id)
      .execute();
    expect(audit).toHaveLength(1);
    expect(JSON.stringify([rows, audit])).not.toContain("ocw_r_");
  });

  test("a_token_is_at_most_512_characters", async () => {
    const long = { ...runner, runnerRef: "r".repeat(80) };
    expect(
      (await mintRunnerToken(deps, long)).token.length,
    ).toBeLessThanOrEqual(512);
    const far = {
      ...deps,
      config: {
        ...deps.config,
        publicUrl: `https://${"a".repeat(60)}.${"b".repeat(60)}.test`,
      },
    };
    await expect(mintRunnerToken(far, long)).rejects.toMatchObject({
      status: 400,
      code: "invalid_request",
    });
  });

  test("a_live_token_names_its_runner", async () => {
    const token = await mint();
    clock.advance(2 * MINUTE);
    expect(await runnerCaller(deps, token)).toEqual({
      runnerId: runner.id,
      runnerRef: "desktop-runner-1",
      sessionId,
      userId: U1,
      capabilities: STOCK_CAPABILITIES,
      tokenSha256: hashToken(token),
      heldOnly: false,
    });
    const row = await db.kysely
      .selectFrom("app.desktop_runners")
      .select("last_seen_at")
      .where("id", "=", runner.id)
      .executeTakeFirstOrThrow();
    expect(row.last_seen_at.getTime()).toBe(clock.now());
  });

  test("an_edited_head_is_refused", async () => {
    const token = await mint();
    const [head = "", secret] = token.split(".");
    const flipped = `${head.slice(0, -1)}${head.endsWith("A") ? "B" : "A"}`;
    const later = Buffer.from(
      JSON.stringify({ ...headOf(token), e: clock.now() + 365 * 86_400_000 }),
    ).toString("base64url");
    for (const h of [flipped, later])
      expect(await runnerCaller(deps, `${h}.${secret}`)).toBeNull();
    expect(await runnerCaller(deps, token)).not.toBeNull();
  });

  test("a_token_lives_60_minutes", async () => {
    const token = await mint();
    clock.advance(59 * MINUTE);
    expect(await runnerCaller(deps, token)).not.toBeNull();
    clock.advance(MINUTE + 1);
    expect(await runnerCaller(deps, token)).toBeNull();
  });

  test("a_new_token_ends_the_older_one_on_its_first_use", async () => {
    const first = await mint();
    clock.advance(1);
    const second = await mint();
    // Its own first use must not end the newer one.
    expect(await runnerCaller(deps, first)).not.toBeNull();
    expect(await runnerCaller(deps, second)).not.toBeNull();
    expect(await runnerCaller(deps, first)).toBeNull();
    expect(await runnerCaller(deps, second)).not.toBeNull();
  });

  test("tokens_minted_in_the_same_millisecond_do_not_end_each_other", async () => {
    const tokens = [await mint(), await mint(), await mint()];
    const callers = await Promise.all(tokens.map((t) => runnerCaller(deps, t)));
    expect(callers).not.toContain(null);
    for (const t of tokens) expect(await runnerCaller(deps, t)).not.toBeNull();
  });

  test("the_switch_off_refuses_a_live_token", async () => {
    const token = await mint();
    expect(await runnerCaller({ ...deps, config }, token)).toBeNull();
  });

  test("a_held_token_outlives_its_expiry_and_a_newer_token", async () => {
    const old = await mint();
    const caller = await runnerCaller(deps, old);
    clock.advance(30 * MINUTE);
    const next = await mint();
    await holdToken(
      deps.db,
      caller?.tokenSha256 as Buffer,
      new Date(clock.now() + 35 * MINUTE),
    );
    // Its first use ends the older ones.
    expect(await runnerCaller(deps, next)).not.toBeNull();
    expect(await runnerCaller(deps, old)).not.toBeNull();
    clock.advance(34 * MINUTE);
    expect(await runnerCaller(deps, old)).not.toBeNull();
    clock.advance(2 * MINUTE);
    expect(await runnerCaller(deps, old)).toBeNull();
  });

  test("a_token_is_held_only_when_nothing_else_keeps_it", async () => {
    const heldOnly = async (t: string) =>
      (await runnerCaller(deps, t))?.heldOnly;
    const superseded = await mint();
    const hold = new Date(clock.now() + 120 * MINUTE);
    await holdToken(deps.db, hashToken(superseded), hold);
    expect(await heldOnly(superseded)).toBe(false);
    clock.advance(1);
    const next = await mint();
    await holdToken(deps.db, hashToken(next), hold);
    expect(await heldOnly(next)).toBe(false);
    expect(await heldOnly(superseded)).toBe(true);
    clock.advance(60 * MINUTE);
    expect(await heldOnly(next)).toBe(true);
  });

  test("a_hold_keeps_no_other_token", async () => {
    const other = await mint();
    clock.advance(1);
    const held = await mint();
    await holdToken(
      deps.db,
      hashToken(held),
      new Date(clock.now() + 60 * MINUTE),
    );
    expect(await runnerCaller(deps, held)).not.toBeNull();
    expect(await runnerCaller(deps, other)).toBeNull();
  });

  const ends: [string, () => Promise<unknown>][] = [
    [
      "its_runner",
      () =>
        db.kysely
          .updateTable("app.desktop_runners")
          .set({ revoked_at: new Date(clock.now()) })
          .execute(),
    ],
    [
      "its_session",
      () =>
        db.kysely
          .updateTable("app.sessions_desktop")
          .set({ revoked_at: new Date(clock.now()) })
          .execute(),
    ],
    [
      "the_members_access",
      () => db.kysely.deleteFrom("app.user_groups").execute(),
    ],
    [
      "the_runner_switch",
      async () => {
        deps = { ...deps, config: { ...deps.config, desktopRunners: false } };
      },
    ],
  ];
  test.each(ends)("a_held_token_ends_with_%s", async (_name, end) => {
    const token = await mint();
    await holdToken(
      deps.db,
      hashToken(token),
      new Date(clock.now() + 60 * MINUTE),
    );
    expect(await runnerCaller(deps, token)).not.toBeNull();
    await end();
    expect(await runnerCaller(deps, token)).toBeNull();
  });

  test("with_automations_off_a_hold_keeps_no_token", async () => {
    const token = await mint();
    await holdToken(
      deps.db,
      hashToken(token),
      new Date(clock.now() + 120 * MINUTE),
    );
    const off = {
      ...deps,
      config: { ...deps.config, desktopAutomations: false },
    };
    expect((await runnerCaller(off, token))?.heldOnly).toBe(false);
    clock.advance(61 * MINUTE);
    expect(await runnerCaller(off, token)).toBeNull();
    expect(await runnerCaller(deps, token)).not.toBeNull();
  });

  test("a_revoked_runner_an_ended_session_and_a_member_without_access_are_refused", async () => {
    const token = await mint();
    const at = new Date(clock.now());
    const session = (set: {
      revoked_at?: Date | null;
      expires_at?: Date;
      via?: "handoff" | "workspace";
    }) =>
      db.kysely
        .updateTable("app.sessions_desktop")
        .set(set)
        .where("id", "=", sessionId)
        .execute();
    const live = new Date(clock.now() + 86_400_000);
    const cases: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
      [
        "session revoked",
        () => session({ revoked_at: at }),
        () => session({ revoked_at: null }),
      ],
      [
        "session expired",
        () => session({ expires_at: at }),
        () => session({ expires_at: live }),
      ],
      [
        "workspace session",
        () => session({ via: "workspace" }),
        () => session({ via: "handoff" }),
      ],
      [
        "not a member",
        () => db.kysely.deleteFrom("app.user_groups").execute(),
        () =>
          db.kysely
            .insertInto("app.user_groups")
            .values({ user_id: U1, group_name: "cowork_users" })
            .execute(),
      ],
      [
        "runner revoked",
        () =>
          db.kysely
            .updateTable("app.desktop_runners")
            .set({ revoked_at: at })
            .execute(),
        () =>
          db.kysely
            .updateTable("app.desktop_runners")
            .set({ revoked_at: null })
            .execute(),
      ],
      [
        "session row gone",
        () => db.kysely.deleteFrom("app.sessions_desktop").execute(),
        async () => {},
      ],
    ];
    for (const [name, end, restore] of cases) {
      expect(await runnerCaller(deps, token), name).not.toBeNull();
      await end();
      expect(await runnerCaller(deps, token), name).toBeNull();
      await restore();
    }
  });

  test("other_token_kinds_are_not_runner_tokens", async () => {
    // Any read of the database throws.
    const blind = {
      ...deps,
      db: new Proxy({} as ServerDeps["db"], {
        get: () => {
          throw new Error("read the database");
        },
      }),
    };
    const token = await mint();
    for (const bad of [
      mintToken("session").token,
      mintToken("mcp").token,
      mintToken("grant").token,
      mintToken("key").token,
      mintToken("runner").token,
      `${token}.x`,
      `x.${token}`,
      "",
    ])
      expect(await runnerCaller(blind, bad)).toBeNull();
  });
});
