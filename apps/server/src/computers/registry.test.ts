import { createHash, randomUUID } from "node:crypto";
import { sql } from "@open-cowork/core";
import { beforeEach, expect, test } from "vitest";
import type { ServerDeps } from "../deps.js";
import {
  listRunners,
  registerRunner,
  revokeRunner,
} from "../desktop-runners/registry.js";
import { Registration } from "../desktop-runners/wire.js";
import type { Principal } from "../http/principal.js";
import { registration } from "../testing/fake-runner.js";
import {
  liveDesktopSessions,
  seedDesktopSession,
  seedUser,
  U1,
  U2,
} from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import {
  computerOf,
  computerOfRunner,
  disconnectComputer,
  ensureComputer,
  listComputers,
  MAX_COMPUTERS,
  removeComputer,
  renameComputer,
} from "./registry.js";

const REF = "desktop-runner-1";

forEachServerEngine("computer registry", ({ db, deps: kit, config }) => {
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
  const runnerFor = async (who: Principal, runnerId = REF) =>
    (
      await registerRunner(
        deps,
        who,
        Registration.parse(registration({ runnerId })),
      )
    ).runner;
  // Each id is a Mac of its own, which keeps its key through every sign-in.
  const keyOf = (runnerRef: string) =>
    createHash("sha256")
      .update(runnerRef.split(":")[0] as string)
      .digest("hex");
  const report = (
    who: Principal,
    runnerRef = REF,
    label = "Studio",
    machineKey = keyOf(runnerRef),
  ) =>
    ensureComputer(
      deps,
      { userId: who.userId, runnerRef },
      {
        label,
        platform: "darwin",
        appVersion: "0.18.82",
        sessionId: who.sessionId,
        machineKey,
      },
    );
  const keyless = (who: Principal) =>
    ensureComputer(
      deps,
      { userId: who.userId, runnerRef: REF },
      {
        label: "Studio",
        platform: "darwin",
        appVersion: "0.18.82",
        sessionId: who.sessionId,
      },
    );
  const runnerCall = ({ userId, sessionId }: Principal, runnerRef = REF) =>
    computerOfRunner(deps, { userId, sessionId, runnerRef });
  const NOT_REPORTED = { status: 409, code: "computer_not_reported" };
  const CONFLICT = { status: 409, code: "computer_identity_conflict" };
  const audits = async (id: string) =>
    (
      await db.kysely
        .selectFrom("app.audit_log")
        .select("action")
        .where("target_id", "=", id)
        .orderBy("seq")
        .execute()
    ).map((r) => r.action);
  const grant = (target_id: string, source_id: string) =>
    db.kysely
      .insertInto("app.computer_grants")
      .values({
        user_id: U1,
        target_id,
        source_id,
        folders: ["/Users/a/x"],
        writable_folders: [],
        reported_at: new Date(deps.now()),
      })
      .execute();
  const grants = () =>
    db.kysely
      .selectFrom("app.computer_grants")
      .select(["target_id", "source_id"])
      .execute();
  const revokedWith = async (runnerId: string) =>
    (
      await db.kysely
        .selectFrom("app.audit_log")
        .select("after")
        .where("target_id", "=", runnerId)
        .where("action", "=", "desktop_runner.revoke")
        .execute()
    ).map((r) => r.after);

  beforeEach(async () => {
    deps = {
      ...kit,
      config: { ...config, desktopRunners: true, computers: true },
    };
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    await seedUser(db, U2);
    p = await signIn(U1);
  });

  test("a_report_makes_one_row_and_a_second_report_updates_it", async () => {
    const first = await report(p);
    expect(first).toMatchObject({
      userId: U1,
      runnerRef: REF,
      label: "Studio",
      platform: "darwin",
      appVersion: "0.18.82",
      sessionId: p.sessionId,
      lastSeenAt: new Date(deps.now()),
    });
    const second = await report(p, REF, "Desk");
    expect(second).toEqual({ ...first, label: "Desk" });
    expect(await listComputers(deps, U1)).toEqual([second]);
    expect(await audits(first.id)).toEqual(["computer.registered"]);
  });

  test("a_rename_survives_the_next_report", async () => {
    const { id } = await report(p);
    expect((await renameComputer(deps, U1, id, "Mine")).label).toBe("Mine");
    expect((await report(p, REF, "Studio 2")).label).toBe("Mine");
    expect(await audits(id)).toEqual([
      "computer.registered",
      "computer.renamed",
    ]);
  });

  test("the_21st_computer_is_refused", async () => {
    // All at once, so the cap also holds between requests.
    const made = await Promise.allSettled(
      Array.from({ length: MAX_COMPUTERS + 1 }, (_, i) =>
        report(p, `desktop-runner-${i}`),
      ),
    );
    expect(
      made.flatMap((r) => (r.status === "rejected" ? [r.reason] : [])),
    ).toEqual([
      expect.objectContaining({ status: 409, code: "too_many_computers" }),
    ]);
    const rows = await listComputers(deps, U1);
    expect(rows).toHaveLength(MAX_COMPUTERS);
    // A known one still reports, and another member has their own cap.
    await report(p, rows[0]?.runnerRef);
    await report(await signIn(U2));
    // Removing one makes room.
    await removeComputer(deps, U1, rows[0]?.id as string);
    await report(p, "desktop-runner-new");
  });

  test("two_first_reports_at_once_make_one_row", async () => {
    const [a, b] = await Promise.all([report(p), report(p)]);
    expect(a?.id).toBe(b?.id);
    expect(await listComputers(deps, U1)).toHaveLength(1);
  });

  test("remove_revokes_the_runner_deletes_grants_both_ways_and_audits", async () => {
    const mac = await report(p);
    const other = await report(p, "desktop-runner-2");
    const third = await report(p, "desktop-runner-3");
    const plain = await runnerFor(p);
    const suffixed = await runnerFor(p, `${REF}:${config.org.id}`);
    const twice = await runnerFor(
      p,
      `${REF}:${config.org.id}:${config.org.id}`,
    );
    const kept = await runnerFor(p, "desktop-runner-2");
    await grant(mac.id, other.id);
    await grant(other.id, mac.id);
    await grant(third.id, other.id);

    await removeComputer(deps, U1, mac.id);

    expect((await listRunners(deps, U1)).map((r) => r.id)).toEqual([kept.id]);
    for (const { id } of [plain, suffixed, twice])
      expect(await revokedWith(id)).toEqual([{ reason: "device_removed" }]);
    expect(await grants()).toEqual([
      { target_id: third.id, source_id: other.id },
    ]);
    expect(await audits(mac.id)).toEqual([
      "computer.registered",
      "computer.removed",
    ]);
    expect((await listComputers(deps, U1)).map((r) => r.id)).not.toContain(
      mac.id,
    );
    await expect(removeComputer(deps, U1, mac.id)).rejects.toMatchObject({
      status: 404,
    });
  });

  test("a_report_and_a_runner_call_resolve_one_row", async () => {
    const { id } = await report(p);
    const suffixed = `${REF}:${config.org.id}`;
    for (const row of [
      await runnerCall(p),
      await runnerCall(p, suffixed),
      await report(p, suffixed),
    ])
      expect(row).toMatchObject({ id, runnerRef: REF });
  });

  test("a_runner_call_before_the_first_report_makes_no_computer", async () => {
    await expect(runnerCall(p)).rejects.toMatchObject(NOT_REPORTED);
    expect(await listComputers(deps, U1)).toEqual([]);
  });

  test("another_sign_in_is_not_taken_for_the_computer", async () => {
    const mac = await report(p);
    const other = await signIn(U1);
    deps.now = () => kit.now() + 60_000;
    const org = config.org.id;
    for (const ref of [REF, `${REF}:${org}`, `${REF}:${org}:${org}`]) {
      await expect(runnerCall(other, ref)).rejects.toMatchObject(NOT_REPORTED);
      await expect(
        report(other, ref, "Taken", "b".repeat(64)),
      ).rejects.toMatchObject(CONFLICT);
    }
    await expect(keyless(other)).rejects.toMatchObject(CONFLICT);
    expect(await listComputers(deps, U1)).toEqual([mac]);
  });

  test("a_mac_that_signs_in_again_takes_its_computer_with_it", async () => {
    const { id } = await report(p);
    const again = await signIn(U1);
    await report(again);
    expect(await runnerCall(again)).toMatchObject({
      id,
      sessionId: again.sessionId,
    });
    await expect(runnerCall(p)).rejects.toMatchObject(NOT_REPORTED);
  });

  test("a_late_report_of_the_macs_earlier_sign_in_changes_nothing", async () => {
    await report(p);
    const again = await signIn(U1);
    await sql`update app.sessions_desktop set created_at = created_at - interval '1 minute' where id = ${p.sessionId}`.execute(
      db.kysely,
    );
    const { id } = await report(again);
    await expect(report(p)).rejects.toMatchObject(CONFLICT);
    expect((await runnerCall(again)).id).toBe(id);
    await disconnectComputer(deps, await signIn(U1), id);
    await expect(report(p)).rejects.toMatchObject(CONFLICT);
    expect((await computerOf(deps, U1, id)).disconnectedAt).not.toBeNull();
  });

  // A stock Mac leaves the key out until it has read the feature flag, and for good when it can't read its hardware id.
  test("a_computer_without_a_key_stays_with_its_sign_in", async () => {
    const mac = await keyless(p);
    const other = await signIn(U1);
    await expect(keyless(other)).rejects.toMatchObject(CONFLICT);
    await expect(report(other)).rejects.toMatchObject(CONFLICT);
    expect(await listComputers(deps, U1)).toEqual([mac]);
    // Its own sign-in may add the key, still report without it, and never change it.
    await report(p);
    await keyless(p);
    await expect(
      report(p, REF, "Studio", "b".repeat(64)),
    ).rejects.toMatchObject(CONFLICT);
    expect((await report(other)).id).toBe(mac.id);
  });

  test("a_new_runner_row_for_the_same_mac_keeps_the_computer", async () => {
    const mac = await report(p);
    const other = await report(p, "desktop-runner-2");
    await grant(mac.id, other.id);
    const old = await runnerFor(p);
    await revokeRunner(deps, old.id, "session_ended");
    const again = await signIn(U1);
    const fresh = await runnerFor(again);
    expect(fresh.id).not.toBe(old.id);

    expect((await report(again)).id).toBe(mac.id);
    expect(await grants()).toHaveLength(1);
    expect(await listComputers(deps, U1)).toHaveLength(2);

    await removeComputer(deps, U1, mac.id);
    expect(await listRunners(deps, U1)).toEqual([]);
  });

  test("a_removed_mac_that_reports_again_gets_a_new_id", async () => {
    const { id } = await report(p);
    await renameComputer(deps, U1, id, "Mine");
    await removeComputer(deps, U1, id);
    const back = await report(p);
    expect(back.id).not.toBe(id);
    expect(back.label).toBe("Studio");
  });

  test("disconnect_revokes_the_runner_and_the_reporting_session", async () => {
    const { id } = await report(p);
    await runnerFor(p);
    const elsewhere = await signIn(U1);

    const { row, signedOut } = await disconnectComputer(deps, elsewhere, id);

    expect(signedOut).toBe(true);
    expect(row.disconnectedAt).toEqual(new Date(deps.now()));
    expect(await listRunners(deps, U1)).toEqual([]);
    // Only the caller's own session is left.
    expect(await liveDesktopSessions(db, U1)).toBe(1);
    expect(await audits(id)).toEqual([
      "computer.registered",
      "computer.disconnected",
    ]);
  });

  test("disconnect_refuses_the_callers_own_computer", async () => {
    const { id } = await report(p);
    await expect(disconnectComputer(deps, p, id)).rejects.toMatchObject({
      status: 400,
      code: "invalid_request",
    });
    expect(await liveDesktopSessions(db, U1)).toBe(1);
  });

  test("a_report_under_a_new_session_reconnects_and_a_runner_call_does_not", async () => {
    const { id } = await report(p);
    await disconnectComputer(deps, await signIn(U1), id);
    const again = await signIn(U1);
    for (const who of [p, again])
      await expect(runnerCall(who)).rejects.toMatchObject(NOT_REPORTED);
    // One already under way when its session ended.
    expect((await report(p)).disconnectedAt).not.toBeNull();
    const back = await report(again);
    expect(back).toMatchObject({ id, disconnectedAt: null });
  });

  test("a_mac_that_signs_in_again_during_its_disconnect_is_not_left_disconnected", async () => {
    const { id } = await report(p);
    await runnerFor(p);
    const back = await signIn(U1);
    let late: Promise<unknown> | undefined;
    const during = {
      ...deps,
      // Written between the read of the computer and the end of its session.
      log: (line: string) => {
        if (line.includes("desktop_runner.revoke")) late ??= report(back);
      },
    };
    await disconnectComputer(during, await signIn(U1), id);
    expect(late).toBeDefined();
    await late;
    expect(await report(back)).toMatchObject({ id, disconnectedAt: null });
  });

  test("two_removes_at_once_remove_it_once", async () => {
    const { id } = await report(p);
    const done = await Promise.allSettled([
      removeComputer(deps, U1, id),
      removeComputer(deps, U1, id),
    ]);
    expect(done.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await audits(id)).toEqual([
      "computer.registered",
      "computer.removed",
    ]);
  });

  test("member_b_cannot_read_rename_remove_or_disconnect_member_a's_computer", async () => {
    const mac = await report(p);
    await runnerFor(p);
    const b = await signIn(U2);
    // Another member's desktop may send the same id: it is a different computer.
    expect((await report(b)).id).not.toBe(mac.id);
    for (const id of [mac.id, randomUUID(), "x", "a\u0000b"]) {
      for (const attempt of [
        () => computerOf(deps, U2, id),
        () => renameComputer(deps, U2, id, "Taken"),
        () => removeComputer(deps, U2, id),
        () => disconnectComputer(deps, b, id),
      ])
        await expect(attempt()).rejects.toMatchObject({
          status: 404,
          code: "not_found",
        });
    }
    expect(await computerOf(deps, U1, mac.id)).toEqual(mac);
    expect(await listRunners(deps, U1)).toHaveLength(1);
  });
});
