import { randomBytes, randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import {
  columnTypes,
  countWhere,
  forEachEngine,
  insert,
  tablesIn,
} from "../testing/index.js";
import { sql } from "./tx.js";

const hour = () => new Date(Date.now() + 3_600_000);
let codes = 0;
const userCode = () => `CODE${String(++codes).padStart(4, "0")}`;

forEachEngine("schema 0001-0002", ({ db }) => {
  // forEachEngine has already migrated the database.
  const user = async () => {
    const id = `sub-${randomUUID()}`;
    await insert(db, "app.users", { id, email: `${id}@cowork.test` });
    return id;
  };
  const org = async () => {
    const id = `org-${randomUUID()}`;
    await insert(db, "app.orgs", { id, slug: id, name: "Org" });
    return id;
  };
  const session = (u: string) => ({
    sha256: randomBytes(32),
    user_id: u,
    via: "handoff",
    expires_at: hour(),
  });
  const grant = (u: string, o: string) => ({
    sha256: randomBytes(32),
    user_id: u,
    org_id: o,
    desktop_scheme: "openwork",
    expires_at: hour(),
  });
  const deviceCode = () => ({
    device_sha256: randomBytes(32),
    user_code: userCode(),
    client_id: "openwork-desktop",
    expires_at: hour(),
  });

  test("tables and pinned types", async () => {
    expect(await tablesIn(db, "app")).toEqual([
      "device_codes",
      "groups",
      "handoff_grants",
      "memberships",
      "orgs",
      "sessions_desktop",
      "user_groups",
      "users",
    ]);
    expect(await columnTypes(db, "app", "users")).toMatchObject({
      id: "text",
      is_admin: "boolean",
      synced_at: "timestamp with time zone",
    });
    expect(await columnTypes(db, "app", "sessions_desktop")).toMatchObject({
      id: "uuid",
      sha256: "bytea",
      expires_at: "timestamp with time zone",
      via: "text",
    });
    expect(await columnTypes(db, "app", "handoff_grants")).toMatchObject({
      sha256: "bytea",
      used_at: "timestamp with time zone",
    });
    expect(await columnTypes(db, "app", "device_codes")).toMatchObject({
      id: "uuid",
      user_code: "text",
      interval_seconds: "integer",
    });
  });

  test("otherwise-valid rows insert, and uuid ids default", async () => {
    const u = await user();
    const o = await org();
    await insert(db, "app.memberships", {
      user_id: u,
      org_id: o,
      role: "member",
    });
    await insert(db, "app.sessions_desktop", session(u));
    await insert(db, "app.handoff_grants", grant(u, o));
    await insert(db, "app.device_codes", deviceCode());
    expect(await countWhere(db, "app.sessions_desktop", "user_id", u)).toBe(1);
    expect(await countWhere(db, "app.handoff_grants", "user_id", u)).toBe(1);
  });

  test("checks hold", async () => {
    const u = await user();
    const o = await org();
    await expect(
      insert(db, "app.users", {
        id: `sub-${randomUUID()}`,
        email: "x@cowork.test",
        status: "gone",
      }),
    ).rejects.toThrow(/users_status_check/);
    await expect(
      insert(db, "app.memberships", { user_id: u, org_id: o, role: "guest" }),
    ).rejects.toThrow(/memberships_role_check/);
    await expect(
      insert(db, "app.sessions_desktop", {
        ...session(u),
        sha256: Buffer.alloc(31),
      }),
    ).rejects.toThrow(/sessions_desktop_sha256_check/);
    await expect(
      insert(db, "app.sessions_desktop", { ...session(u), via: "password" }),
    ).rejects.toThrow(/sessions_desktop_via_check/);
    await expect(
      insert(db, "app.handoff_grants", {
        ...grant(u, o),
        sha256: Buffer.alloc(33),
      }),
    ).rejects.toThrow(/handoff_grants_sha256_check/);
    await expect(
      insert(db, "app.handoff_grants", {
        ...grant(u, o),
        desktop_scheme: "http",
      }),
    ).rejects.toThrow(/handoff_grants_desktop_scheme_check/);
    await expect(
      insert(db, "app.device_codes", {
        ...deviceCode(),
        device_sha256: Buffer.alloc(31),
      }),
    ).rejects.toThrow(/device_codes_device_sha256_check/);
    await expect(
      insert(db, "app.device_codes", { ...deviceCode(), user_code: "abc" }),
    ).rejects.toThrow(/device_codes_user_code_check/);
    await expect(
      insert(db, "app.device_codes", { ...deviceCode(), status: "expired" }),
    ).rejects.toThrow(/device_codes_status_check/);
  });

  test("deleting a user cascades to sessions, grants, groups", async () => {
    const u = await user();
    const o = await org();
    const group = `grp-${randomUUID()}`;
    await insert(db, "app.groups", { name: group, friendly_name: "Group" });
    await insert(db, "app.user_groups", { user_id: u, group_name: group });
    await insert(db, "app.memberships", {
      user_id: u,
      org_id: o,
      role: "owner",
    });
    await insert(db, "app.sessions_desktop", session(u));
    await insert(db, "app.handoff_grants", grant(u, o));
    await insert(db, "app.device_codes", { ...deviceCode(), user_id: u });
    const tables = [
      "app.user_groups",
      "app.memberships",
      "app.sessions_desktop",
      "app.handoff_grants",
      "app.device_codes",
    ];
    for (const t of tables)
      expect(await countWhere(db, t, "user_id", u)).toBe(1);

    await sql`delete from app.users where id = ${u}`.execute(db.kysely);

    for (const t of tables)
      expect(await countWhere(db, t, "user_id", u)).toBe(0);
    expect(await countWhere(db, "app.users", "id", u)).toBe(0);
    // The group itself stays; only the link goes.
    expect(await countWhere(db, "app.groups", "name", group)).toBe(1);
  });
});
