import { sql } from "@open-cowork/core";
import { expect, test } from "vitest";
import {
  groupsOf,
  lastAudit,
  member,
  PUBLIC,
  roleOf,
  rowOf,
  U1,
  U2,
} from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";
import { ensureOrg, recordLogin } from "./login.js";

forEachServerEngine(
  "login upsert",
  ({ deps, app, db, config, idp }) => {
    test("first login creates user, groups, membership and audit", async () => {
      expect(
        await recordLogin(
          deps,
          member(U1, ["cowork_users", "cowork_admins", "eng"]),
        ),
      ).toBe("ok");
      expect(await rowOf(db, "users", U1)).toMatchObject({
        status: "active",
        is_admin: true,
      });
      expect(await groupsOf(db, U1)).toEqual([
        "cowork_admins",
        "cowork_users",
        "eng",
      ]);
      expect(await roleOf(db, U1, "org_cowork")).toBe("admin");
      expect(await lastAudit(db)).toMatchObject({
        action: "identity.login",
        actorSub: U1,
        result: "ok",
      });
    });

    test("a later login replaces groups", async () => {
      await recordLogin(deps, member(U1, ["cowork_users", "cowork_admins"]));
      await recordLogin(deps, member(U1, ["cowork_users"]));
      expect(await rowOf(db, "users", U1)).toMatchObject({ is_admin: false });
      expect(await groupsOf(db, U1)).toEqual(["cowork_users"]);
      expect(await roleOf(db, U1, "org_cowork")).toBe("member");
    });

    // "contractors", not "eng": the first test has already created "eng".
    test("non-member writes nothing but a denied audit row", async () => {
      expect(await recordLogin(deps, member(U2, ["contractors"]))).toBe(
        "not_member",
      );
      expect(await rowOf(db, "users", U2)).toBeUndefined();
      expect(
        await db.kysely
          .selectFrom("app.groups")
          .where("name", "=", "contractors")
          .selectAll()
          .execute(),
      ).toEqual([]);
      expect(await lastAudit(db)).toMatchObject({
        action: "identity.login",
        actorSub: U2,
        result: "denied",
      });
    });

    test("recordLogin logs the audit line only after commit", async () => {
      const lines: string[] = [];
      const d = { ...deps, log: (l: string) => lines.push(l) };
      await recordLogin(d, member(U1));
      expect(lines.filter((l) => l.includes("identity.login"))).toHaveLength(1);
    });

    test("ensureOrg is idempotent and renames", async () => {
      await ensureOrg(db, config.org);
      await ensureOrg(db, config.org);
      await ensureOrg(db, { ...config.org, name: "Renamed" });
      expect(
        await db.kysely.selectFrom("app.orgs").select(["id", "name"]).execute(),
      ).toEqual([{ id: "org_cowork", name: "Renamed" }]);
    });

    test("account link sets ba_user_id", async () => {
      await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      const ba = await sql<{
        id: string;
      }>`select id from auth."user" where email = 'a@x.test'`.execute(
        db.kysely,
      );
      expect((await rowOf(db, "users", U1))?.ba_user_id).toBe(ba.rows[0]?.id);
    });
  },
  {
    idp: [{ sub: U1, email: "a@x.test", name: "A", groups: ["cowork_users"] }],
  },
);
