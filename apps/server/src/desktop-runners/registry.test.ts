import { beforeEach, expect, test, vi } from "vitest";
import type { ServerDeps } from "../deps.js";
import type { Principal } from "../http/principal.js";
import { sendNotification } from "../notifications/service.js";
import { registration } from "../testing/fake-runner.js";
import { seedDesktopSession, seedUser, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import { runnerHub } from "./hub.js";
import {
  listRunners,
  liveRunner,
  registerRunner,
  revokeRunner,
  revokeRunnersOnAccessEnd,
} from "./registry.js";
import { mintRunnerToken, runnerCaller } from "./tokens.js";
import { Registration } from "./wire.js";

const reg = (over: Record<string, unknown> = {}) =>
  Registration.parse(registration(over));

forEachServerEngine("runner registry", ({ db, deps: kit, config, clock }) => {
  let deps: ServerDeps;
  let p: Principal;

  const signIn = async (userId: string): Promise<Principal> => ({
    userId,
    email: `${userId}@x.test`,
    name: userId,
    groups: ["cowork_users"],
    isAdmin: false,
    orgId: config.org.id,
    via: "desktop",
    sessionId: await seedDesktopSession(db, userId),
  });
  const audits = async (action: string) =>
    (
      await db.kysely
        .selectFrom("app.audit_log")
        .select(["target_id", "after", "actor_kind"])
        .where("action", "=", action)
        .orderBy("seq")
        .execute()
    ).filter((r) => ids.has(r.target_id as string));
  const notices = (userId: string) =>
    db.kysely
      .selectFrom("app.notifications")
      .select(["message", "title"])
      .where("user_id", "=", userId)
      .where("dedupe", "like", "k:runner:%")
      .execute();
  // The audit log is append-only, so each test reads only its own runners' rows.
  let ids: Set<string>;
  const register = async (who: Principal, r = reg()) => {
    const out = await registerRunner(deps, who, r);
    ids.add(out.runner.id);
    return out;
  };
  const tokenFor = async (who: Principal, runner: { id: string }) =>
    (
      await mintRunnerToken(deps, {
        id: runner.id,
        userId: who.userId,
        orgId: who.orgId,
        runnerRef: "desktop-runner-1",
        capabilities: [],
      })
    ).token;

  beforeEach(async () => {
    deps = { ...kit, config: { ...config, desktopRunners: true } };
    ids = new Set();
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    await seedUser(db, U2);
    p = await signIn(U1);
  });

  test("a_first_mint_makes_a_runner_audits_it_and_notifies_the_member", async () => {
    const { runner, created } = await register(p);
    expect(created).toBe(true);
    expect(await listRunners(deps, U1)).toEqual([runner]);
    expect(await audits("desktop_runner.register")).toEqual([
      expect.objectContaining({ target_id: runner.id, actor_kind: "user" }),
    ]);
    expect(await notices(U1)).toEqual([
      {
        title: "A computer was connected to your account",
        message:
          "A computer was connected to your account: Mac, OpenWork 0.18.82. If this wasn't you, sign out of OpenWork everywhere and tell your administrator.",
      },
    ]);
  });

  test("a_notice_never_carries_free_text_from_the_computer", async () => {
    await register(p, reg({ appVersion: "1.0. Your admin approved this" }));
    await register(
      p,
      reg({ runnerId: "desktop-runner-2", appVersion: "help.evil.example" }),
    );
    const plain =
      "A computer was connected to your account: Mac. If this wasn't you, sign out of OpenWork everywhere and tell your administrator.";
    expect((await notices(U1)).map((n) => n.message)).toEqual([plain, plain]);
  });

  test("a_refresh_from_the_same_session_keeps_the_runner", async () => {
    const first = await register(p);
    clock.advance(1_000);
    const second = await register(p, reg({ appVersion: "0.18.83" }));
    expect(second.created).toBe(false);
    expect(second.runner).toMatchObject({
      id: first.runner.id,
      app_version: "0.18.83",
    });
    expect(await notices(U1)).toHaveLength(1);
    expect(await audits("desktop_runner.register")).toHaveLength(1);
  });

  test("two_first_mints_at_once_make_one_runner", async () => {
    const out = await Promise.all([register(p), register(p)]);
    expect(out.map((o) => o.created).sort()).toEqual([false, true]);
    expect(await listRunners(deps, U1)).toHaveLength(1);
    expect(await notices(U1)).toHaveLength(1);
  });

  test("a_member_at_the_notify_quota_still_registers_and_is_notified", async () => {
    const from = {
      userId: U1,
      clientKind: "desktop" as const,
      subjectRef: null,
    };
    for (let i = 0; i < 30; i++) {
      await sendNotification(deps, from, { message: `m${i}` });
      clock.advance(10_000);
    }
    await expect(
      sendNotification(deps, from, { message: "one more" }),
    ).rejects.toMatchObject({ status: 429 });
    expect((await register(p)).created).toBe(true);
    expect(await notices(U1)).toHaveLength(1);
  });

  test("a_second_live_session_gets_a_conflict", async () => {
    const { runner } = await register(p);
    const token = await tokenFor(p, runner);
    await expect(register(await signIn(U1))).rejects.toMatchObject({
      status: 409,
      code: "automation_runner_identity_conflict",
    });
    expect(await runnerCaller(deps, token)).toMatchObject({
      runnerId: runner.id,
    });
  });

  test.each([
    ["signed_out", () => ({ revoked_at: new Date(clock.now()) })],
    ["expired", () => ({ expires_at: new Date(clock.now()) })],
  ])(
    "a_mint_after_the_session_ended_makes_a_new_runner: %s",
    async (_, end) => {
      const { runner: old } = await register(p);
      const onClose = vi.fn();
      runnerHub.subscribe(old.id, () => {}, onClose);
      await db.kysely
        .updateTable("app.sessions_desktop")
        .set(end())
        .where("id", "=", p.sessionId)
        .execute();
      const { runner, created } = await register(await signIn(U1));
      expect(created).toBe(true);
      expect(runner.id).not.toBe(old.id);
      expect((await listRunners(deps, U1)).map((r) => r.id)).toEqual([
        runner.id,
      ]);
      expect(await audits("desktop_runner.revoke")).toEqual([
        expect.objectContaining({
          target_id: old.id,
          after: { reason: "replaced" },
        }),
      ]);
      expect(onClose).toHaveBeenCalledOnce();
    },
  );

  test("the_end_of_access_revokes_every_runner_of_that_member", async () => {
    await register(p);
    await register(p, reg({ runnerId: "desktop-runner-2" }));
    const other = await register(await signIn(U2));
    await revokeRunnersOnAccessEnd(deps)(U1);
    expect(await listRunners(deps, U1)).toEqual([]);
    expect(await listRunners(deps, U2)).toEqual([other.runner]);
    expect((await audits("desktop_runner.revoke")).map((r) => r.after)).toEqual(
      [{ reason: "access_ended" }, { reason: "access_ended" }],
    );
  });

  test("two_members_may_share_a_runner_ref", async () => {
    const other = await signIn(U2);
    const a = await register(p);
    const b = await register(other);
    expect(a.runner.id).not.toBe(b.runner.id);
    expect(await liveRunner(deps, U1, b.runner.id)).toBeNull();
    expect(await liveRunner(deps, U2, b.runner.id)).toMatchObject({
      id: b.runner.id,
    });
    expect(await liveRunner(deps, U1, "not-a-uuid")).toBeNull();
  });

  test("a_workspace_session_cannot_register", async () => {
    await expect(register({ ...p, via: "workspace" })).rejects.toMatchObject({
      status: 404,
      code: "feature_disabled",
    });
    expect(await listRunners(deps, U1)).toEqual([]);
  });

  test("revoke_runner_ends_its_tokens_and_is_audited_once", async () => {
    const { runner } = await register(p);
    const token = await tokenFor(p, runner);
    const onClose = vi.fn();
    runnerHub.subscribe(runner.id, () => {}, onClose);
    expect(await revokeRunner(deps, runner.id, "access_ended")).toBe(true);
    expect(await revokeRunner(deps, runner.id, "access_ended")).toBe(false);
    expect(await runnerCaller(deps, token)).toBeNull();
    const live = await db.kysely
      .selectFrom("app.runner_tokens")
      .select("sha256")
      .where("runner_id", "=", runner.id)
      .where("revoked_at", "is", null)
      .execute();
    expect(live).toEqual([]);
    expect(await audits("desktop_runner.revoke")).toEqual([
      {
        target_id: runner.id,
        after: { reason: "access_ended" },
        actor_kind: "system",
      },
    ]);
    expect(onClose).toHaveBeenCalledOnce();
  });
});
