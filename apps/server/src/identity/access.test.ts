import { hashToken } from "@open-cowork/core";
import { afterEach, expect, test } from "vitest";
import {
  betterAuthSessions,
  createDesktopSessionRow,
  insertDeviceCode,
  insertGrant,
  insertMcpToken,
  lastAudit,
  liveDesktopSessions,
  liveMcpTokens,
  member,
  PUBLIC,
  seedUser,
  U1,
  U2,
  U3,
  U5,
} from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";
import { accessOf, endAccess, liveGroups } from "./access.js";
import { recordLogin } from "./login.js";

forEachServerEngine(
  "access",
  ({ deps, app, db, config, idp }) => {
    afterEach(() => {
      deps.accessRevoked.length = 0;
    });

    test("accessOf reflects status and groups", async () => {
      await recordLogin(deps, member(U1));
      expect(await accessOf(db, config, U1)).toMatchObject({
        isMember: true,
        isAdmin: false,
      });
      await seedUser(db, U2, { groups: ["cowork-admins"] });
      expect(await accessOf(db, config, U2)).toMatchObject({
        isMember: false,
        isAdmin: false,
      });
      await db.kysely
        .updateTable("app.users")
        .set({ status: "disabled" })
        .where("id", "=", U1)
        .execute();
      expect((await accessOf(db, config, U1))?.isMember).toBe(false);
      expect(await accessOf(db, config, U5)).toBeNull();
    });

    test("liveGroups is sorted names", async () => {
      await recordLogin(deps, member(U1, ["zeta", "cowork-users", "alpha"]));
      expect(await liveGroups(db, U1)).toEqual([
        "alpha",
        "cowork-users",
        "zeta",
      ]);
    });

    test("endAccess revokes everything and calls hooks after commit", async () => {
      await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      await createDesktopSessionRow(db, U1);
      await insertMcpToken(db, U1);
      await insertGrant(db, U1);
      await insertDeviceCode(db, { userId: U1, status: "approved" });
      expect(await betterAuthSessions(db, U1)).toBeGreaterThan(0);
      const seen: string[] = [];
      deps.accessRevoked.push(async () => {
        throw new Error("boom");
      });
      deps.accessRevoked.push(async (id) => {
        seen.push(id);
      });
      await endAccess(deps, U1, "removed");
      expect(await liveDesktopSessions(db, U1)).toBe(0);
      expect(await liveMcpTokens(db, U1)).toBe(0);
      expect(await betterAuthSessions(db, U1)).toBe(0);
      expect(
        await db.kysely
          .selectFrom("app.handoff_grants")
          .where("user_id", "=", U1)
          .selectAll()
          .execute(),
      ).toEqual([]);
      expect(
        await db.kysely
          .selectFrom("app.device_codes")
          .where("user_id", "=", U1)
          .selectAll()
          .execute(),
      ).toEqual([]);
      expect(seen).toEqual([U1]);
      expect(await lastAudit(db)).toMatchObject({
        action: "identity.access_ended",
        actorSub: null,
        targetId: U1,
        after: { reason: "removed" },
        result: "ok",
      });
    });

    test("endAccess keeps a used grant, a pending code and a denied code", async () => {
      await seedUser(db, U3);
      const used = await insertGrant(db, U3);
      await db.kysely
        .updateTable("app.handoff_grants")
        .set({ used_at: new Date() })
        .where("sha256", "=", hashToken(used))
        .execute();
      const pending = await insertDeviceCode(db);
      const denied = await insertDeviceCode(db, {
        userId: U3,
        status: "denied",
      });
      await endAccess(deps, U3, "removed");
      expect(
        await db.kysely
          .selectFrom("app.handoff_grants")
          .select("used_at")
          .where("sha256", "=", hashToken(used))
          .executeTakeFirst(),
      ).toMatchObject({ used_at: expect.any(Date) });
      const codes = await db.kysely
        .selectFrom("app.device_codes")
        .select("user_code")
        .where("user_code", "in", [pending, denied])
        .execute();
      expect(codes.map((c) => c.user_code).sort()).toEqual(
        [pending, denied].sort(),
      );
    });
  },
  {
    idp: [{ sub: U1, email: "a@x.test", name: "A", groups: ["cowork-users"] }],
  },
);
