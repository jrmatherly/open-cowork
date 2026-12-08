import { afterEach, expect, test, vi } from "vitest";
import {
  fakePocket,
  groupsOf,
  lastAudit,
  lastAuditOf,
  member,
  pocketUser,
  rowOf,
  U1,
  U2,
  U4,
} from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import { accessOf } from "./access.js";
import { recordLogin } from "./login.js";
import { PocketIdError } from "./pocket-id.js";
import { startDirectorySync, syncDirectory } from "./sync.js";

forEachServerEngine("sync", ({ deps, db, config }) => {
  afterEach(() => {
    deps.accessRevoked.length = 0;
  });

  test("failed or implausible sync changes nothing", async () => {
    await recordLogin(deps, member(U1));
    deps.pocketId = {
      listUsers: async () => {
        throw new PocketIdError("timeout");
      },
    };
    expect(await syncDirectory(deps)).toEqual({
      ok: false,
      reason: "fetch_failed",
    });
    expect(await lastAudit(db)).toMatchObject({
      action: "identity.sync",
      actorSub: null,
      actorKind: "system",
      after: { error: "timeout" },
      result: "error",
    });
    deps.pocketId = fakePocket([pocketUser(U1, { groups: ["eng"] })]);
    expect(await syncDirectory(deps)).toEqual({
      ok: false,
      reason: "implausible",
    });
    expect((await accessOf(db, config, U1))?.isMember).toBe(true);
    expect(await lastAudit(db)).toMatchObject({
      action: "identity.sync",
      after: { error: "implausible" },
      result: "error",
    });
  });

  test("disabled in Pocket ID ends access with reason disabled", async () => {
    await recordLogin(deps, member(U1));
    await recordLogin(deps, member(U2));
    deps.pocketId = fakePocket([
      pocketUser(U1, { disabled: true, groups: ["cowork-users"] }),
      pocketUser(U2, { groups: ["cowork-users", "cowork-admins"] }),
    ]);
    expect(await syncDirectory(deps)).toMatchObject({ ok: true, ended: [U1] });
    expect((await rowOf(db, "users", U1))?.status).toBe("disabled");
    expect((await rowOf(db, "users", U2))?.is_admin).toBe(true);
    expect(await lastAuditOf(db, "identity.access_ended")).toMatchObject({
      targetId: U1,
      after: { reason: "disabled" },
    });
    expect(await lastAuditOf(db, "identity.sync")).toMatchObject({
      actorSub: null,
      actorKind: "system",
      after: { ended: 1, skippedNoEmail: 0 },
      result: "ok",
    });
  });

  test("member without email is skipped, not fatal", async () => {
    await recordLogin(deps, member(U1));
    deps.pocketId = fakePocket([
      pocketUser(U1, { email: null, groups: ["cowork-users"] }),
      pocketUser(U4, { email: null, groups: ["cowork-users"] }),
    ]);
    expect(await syncDirectory(deps)).toMatchObject({ ok: true });
    expect(await rowOf(db, "users", U4)).toBeUndefined();
    expect((await rowOf(db, "users", U1))?.email).toBe(`${U1}@x.test`);
    expect(await lastAuditOf(db, "identity.sync")).toMatchObject({
      after: { skippedNoEmail: 1 },
    });
  });

  test("absent from Pocket ID is removed and ends access", async () => {
    await recordLogin(deps, member(U1));
    await recordLogin(deps, member(U2));
    deps.pocketId = fakePocket([pocketUser(U1, { groups: ["cowork-users"] })]);
    expect(await syncDirectory(deps)).toMatchObject({ ok: true, ended: [U2] });
    expect((await rowOf(db, "users", U2))?.status).toBe("removed");
    expect(await lastAuditOf(db, "identity.access_ended")).toMatchObject({
      targetId: U2,
      after: { reason: "removed" },
    });
  });

  test("group renamed in Pocket ID syncs cleanly", async () => {
    await recordLogin(deps, member(U1));
    const g = (name: string) => ({ id: "g-eng", name, friendlyName: name });
    deps.pocketId = fakePocket([
      pocketUser(U1, { groups: ["cowork-users"], extra: [g("eng")] }),
    ]);
    expect(await syncDirectory(deps)).toMatchObject({ ok: true });
    deps.pocketId = fakePocket([
      pocketUser(U1, { groups: ["cowork-users"], extra: [g("engineering")] }),
    ]);
    expect(await syncDirectory(deps)).toMatchObject({ ok: true });
    expect(await groupsOf(db, U1)).toEqual(["cowork-users", "engineering"]);
  });

  test("overlapping runs are skipped", async () => {
    const before = (await lastAuditOf(db, "identity.sync"))?.seq ?? 0;
    let release!: () => void;
    let calls = 0;
    deps.pocketId = {
      listUsers: () => {
        calls++;
        return new Promise((r) => {
          release = () => r([]);
        });
      },
    };
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    try {
      const stop = startDirectorySync({
        ...deps,
        config: {
          ...config,
          pocketId: { ...config.pocketId, syncSeconds: 0.01 },
        },
      });
      vi.advanceTimersByTime(9_999);
      expect(calls).toBe(0);
      vi.advanceTimersByTime(1);
      expect(calls).toBe(1);
      vi.advanceTimersByTime(1_000);
      expect(calls).toBe(1);
      release();
      stop();
    } finally {
      vi.useRealTimers();
    }
    // The released run ends as implausible (active members, none in Pocket ID).
    await vi.waitFor(async () => {
      expect((await lastAuditOf(db, "identity.sync"))?.seq).toBeGreaterThan(
        before,
      );
    });
  });
});
