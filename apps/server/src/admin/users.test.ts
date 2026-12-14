import { beforeAll, beforeEach, expect, test, vi } from "vitest";
import {
  type PocketIdAdmin,
  PocketIdError,
  type PocketUser,
} from "../identity/pocket-id.js";
import {
  ADMIN,
  groupsOf,
  lastAuditOf,
  pocketUser,
  U1,
  U2,
  U3,
  U4,
  U5,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";

// Hex letters, so its upper-cased form differs.
const UPPERABLE = "abcdef00-0000-4000-8000-00000000000a";

const GROUPS = [
  "cowork_users",
  "cowork_admins",
  "cowork_eng",
  "cowork_empty",
  "other_app",
].map((name) => ({
  id: `g-${name}`,
  name,
  friendlyName: name,
}));

type Call = [string, ...unknown[]];

/** A Pocket ID directory that remembers what the routes did to it. */
function fakeDirectory() {
  const users: PocketUser[] = [
    pocketUser(U1, { groups: ["cowork_users", "cowork_admins"] }),
    // other_app is another app's group: the portal never shows or drops it.
    pocketUser(U2, { groups: ["cowork_users", "other_app"] }),
  ];
  const fresh = [U3, U4, U5];
  // Usernames and emails already in Pocket ID; email is checked first, as there.
  const taken = new Set<string>();
  const calls: Call[] = [];
  const admin: PocketIdAdmin = {
    async listUsers() {
      calls.push(["listUsers"]);
      return structuredClone(users);
    },
    async listGroups() {
      calls.push(["listGroups"]);
      return GROUPS;
    },
    async createUser(u) {
      calls.push(["createUser", u]);
      for (const property of ["email", "username"] as const) {
        if (taken.has(u[property])) {
          throw new PocketIdError(409, "already_in_use", property);
        }
      }
      const id = fresh.shift() as string;
      users.push({
        ...pocketUser(id, { email: u.email }),
        groups: GROUPS.filter((g) => u.userGroupIds.includes(g.id)),
      });
      return { id };
    },
    async getUser(id) {
      calls.push(["getUser", id]);
      const u = users.find((x) => x.id === id);
      if (!u) throw new PocketIdError(404);
      return structuredClone(u);
    },
    async setUserGroups(id, groupIds) {
      calls.push(["setUserGroups", id, groupIds]);
      const u = users.find((x) => x.id === id);
      if (!u) throw new PocketIdError(404);
      u.groups = GROUPS.filter((g) => groupIds.includes(g.id));
    },
  };
  return { admin, calls, taken };
}

forEachServerEngine(
  "admin users",
  ({ app, deps, idp, db }) => {
    let cookie: string;
    let dir: ReturnType<typeof fakeDirectory>;
    beforeAll(async () => {
      cookie = (await runLogin(app, idp, { host: ADMIN, sub: U1 }))
        .cookie as string;
    });
    beforeEach(() => {
      dir = fakeDirectory();
      deps.pocketId = dir.admin;
    });
    const call = (method: string, path: string, body?: unknown) =>
      request(app, method, path, { host: ADMIN, cookie, body });
    const create = (email: string, groups: string[] = []) =>
      call("POST", "/api/admin/users", {
        email,
        firstName: "Ann",
        lastName: "Lee",
        groups,
      });
    const created = () =>
      dir.calls.filter((c) => c[0] === "createUser").map((c) => c[1]);

    test("create user always includes the users group", async () => {
      const r = await create("ann@x.test", ["cowork_eng"]);
      expect(r.status).toBe(201);
      expect(await r.json()).toEqual({ id: U3, synced: true });
      expect(created()).toEqual([
        expect.objectContaining({
          email: "ann@x.test",
          userGroupIds: ["g-cowork_users", "g-cowork_eng"],
        }),
      ]);
      expect(await groupsOf(db, U3)).toEqual(["cowork_eng", "cowork_users"]);
    });

    test("create user derives username from the email local part", async () => {
      expect((await create("Ann.Lee+Tag_1-x@x.test")).status).toBe(201);
      expect(created()).toEqual([
        expect.objectContaining({ username: "ann.leetag_1-x" }),
      ]);
      const long = `${"a".repeat(60)}@x.test`;
      expect((await create(long)).status).toBe(201);
      expect(created()[1]).toMatchObject({ username: "a".repeat(50) });
      const empty = await create("+_-@x.test");
      expect(empty.status).toBe(400);
      expect(await empty.json()).toMatchObject({ error: "invalid_request" });
    });

    test("create user with a taken username is 409 username_taken", async () => {
      dir.taken.add("ann");
      const r = await create("ann@x.test");
      expect(r.status).toBe(409);
      expect(await r.json()).toEqual({ error: "username_taken" });
      expect(await lastAuditOf(db, "admin.user.created")).toMatchObject({
        result: "error",
        after: { error: "username_taken" },
      });
    });

    test("create user with a taken email is 409 email_taken", async () => {
      dir.taken.add("ann@x.test");
      dir.taken.add("ann");
      const r = await create("ann@x.test");
      expect(r.status).toBe(409);
      expect(await r.json()).toEqual({ error: "email_taken" });
      expect(await lastAuditOf(db, "admin.user.created")).toMatchObject({
        result: "error",
        after: { error: "email_taken" },
      });
    });

    test("create user answers username_taken for a 409 that names no property", async () => {
      deps.pocketId = {
        ...dir.admin,
        createUser: async () => {
          throw new PocketIdError(409);
        },
      };
      const r = await create("gus@x.test");
      expect(r.status).toBe(409);
      expect(await r.json()).toEqual({ error: "username_taken" });
    });

    test("create user audits admin.user.created with email but no password", async () => {
      expect((await create("bo@x.test")).status).toBe(201);
      const row = await lastAuditOf(db, "admin.user.created");
      expect(row).toMatchObject({
        actorSub: U1,
        actorKind: "user",
        result: "ok",
        after: { email: "bo@x.test", groups: ["cowork_users"] },
      });
      expect(JSON.stringify(row).toLowerCase()).not.toContain("password");
    });

    test("put groups calls adapter then sync", async () => {
      const r = await call("PUT", `/api/admin/users/${U2}/groups`, {
        groups: ["cowork_users", "cowork_eng"],
      });
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ synced: true });
      const kinds = dir.calls.map((c) => c[0]);
      expect([...new Set(kinds)].sort()).toEqual(
        ["getUser", "listGroups", "listUsers", "setUserGroups"].sort(),
      );
      // Sync may confirm absent users with getUser after its listing.
      expect(kinds.lastIndexOf("listUsers")).toBeGreaterThan(
        kinds.indexOf("setUserGroups"),
      );
      expect(dir.calls.find((c) => c[0] === "setUserGroups")).toEqual([
        "setUserGroups",
        U2,
        ["g-cowork_eng", "g-cowork_users", "g-other_app"],
      ]);
      expect(await groupsOf(db, U2)).toEqual([
        "cowork_eng",
        "cowork_users",
        "other_app",
      ]);
      expect(await lastAuditOf(db, "admin.user.groups_changed")).toMatchObject({
        actorSub: U1,
        targetType: "user",
        targetId: U2,
        // In-scope names only on both sides, so the row compares like with like.
        before: { groups: ["cowork_users"] },
        after: { groups: ["cowork_eng", "cowork_users"] },
        result: "ok",
      });
    });

    test("create user answers synced false when sync is running", async () => {
      // An admin sync holds the flag until Pocket ID answers its listing.
      let release!: () => void;
      const gate = new Promise<PocketUser[]>((r) => {
        release = () => r([]);
      });
      let listed = false;
      deps.pocketId = {
        ...dir.admin,
        listUsers: () => {
          listed = true;
          return gate;
        },
      };
      const held = call("POST", "/api/admin/sync");
      await vi.waitFor(() => expect(listed).toBe(true));
      try {
        const r = await create("cy@x.test");
        expect(r.status).toBe(201);
        expect(await r.json()).toEqual({ id: U3, synced: false });
      } finally {
        release();
        await held;
      }
    });

    test("put groups refuses removing yourself from the admins group", async () => {
      const r = await call("PUT", `/api/admin/users/${U1}/groups`, {
        groups: ["cowork_users"],
      });
      expect(r.status).toBe(400);
      expect(await r.json()).toMatchObject({ error: "self_demotion" });
      expect(dir.calls.some((c) => c[0] === "setUserGroups")).toBe(false);
    });

    test("put groups refuses removing yourself from the members group", async () => {
      const r = await call("PUT", `/api/admin/users/${U1}/groups`, {
        groups: ["cowork_admins"],
      });
      expect(r.status).toBe(400);
      expect(await r.json()).toMatchObject({ error: "self_demotion" });
      expect(dir.calls.some((c) => c[0] === "setUserGroups")).toBe(false);
    });

    test("put groups refuses self-demotion whatever the id's case", async () => {
      const own = (await runLogin(app, idp, { host: ADMIN, sub: UPPERABLE }))
        .cookie as string;
      const r = await request(
        app,
        "PUT",
        `/api/admin/users/${UPPERABLE.toUpperCase()}/groups`,
        { host: ADMIN, cookie: own, body: { groups: ["cowork_users"] } },
      );
      expect(r.status).toBe(400);
      expect(await r.json()).toMatchObject({ error: "self_demotion" });
      expect(dir.calls.some((c) => c[0] === "setUserGroups")).toBe(false);
    });

    test("put groups for an id that is no Pocket ID id is 404 before any read", async () => {
      for (const id of ["a%00b", "a.b", "a%20b", "abc", "%2E%2E", `${U2}0`]) {
        const r = await call("PUT", `/api/admin/users/${id}/groups`, {
          groups: ["cowork_users"],
        });
        expect([id, r.status]).toEqual([id, 404]);
        expect(await r.json()).toEqual({ error: "not_found" });
      }
      expect(dir.calls).toEqual([]);
    });

    test("list refuses a NUL in q or in the cursor with 400", async () => {
      const q = await call("GET", "/api/admin/users?q=a%00b");
      expect(q.status).toBe(400);
      expect(await q.json()).toMatchObject({ error: "invalid_request" });
      const nul = Buffer.from(JSON.stringify(["a\u0000", "b"])).toString(
        "base64url",
      );
      const cursor = await call("GET", `/api/admin/users?cursor=${nul}`);
      expect(cursor.status).toBe(400);
      expect(await cursor.json()).toMatchObject({ error: "invalid_request" });
    });

    test("put groups for a user Pocket ID does not know is 404", async () => {
      const r = await call("PUT", `/api/admin/users/${U5}/groups`, {
        groups: ["cowork_users"],
      });
      expect(r.status).toBe(404);
      expect(await r.json()).toEqual({ error: "not_found" });
    });

    test("groups outside the prefix are never listed or assignable", async () => {
      const list = await call("GET", "/api/admin/groups");
      const { groups } = (await list.json()) as { groups: { name: string }[] };
      expect(groups.map((g) => g.name)).not.toContain("other_app");
      const put = await call("PUT", `/api/admin/users/${U1}/groups`, {
        groups: ["cowork_users", "cowork_admins", "other_app"],
      });
      expect(put.status).toBe(400);
      const made = await create("fay@x.test", ["other_app"]);
      expect(made.status).toBe(400);
      expect(
        dir.calls.some(
          (c) => c[0] === "setUserGroups" || c[0] === "createUser",
        ),
      ).toBe(false);
    });

    test("put groups refuses an unknown group name", async () => {
      const r = await call("PUT", `/api/admin/users/${U2}/groups`, {
        groups: ["nope"],
      });
      expect(r.status).toBe(400);
      expect(await r.json()).toMatchObject({ error: "invalid_request" });
    });

    test("list filters by q on email and name", async () => {
      await db.kysely
        .insertInto("app.users")
        .values([
          { id: "zq", email: "zq@y.test", name: "Zed Quill" },
          ...Array.from({ length: 55 }, (_, i) => ({
            id: `bulk-${i}`,
            email: `bulk-${String(i).padStart(2, "0")}@y.test`,
            name: "Bulk",
          })),
        ])
        .execute();
      const list = async (qs: string) => {
        const r = await call("GET", `/api/admin/users${qs}`);
        expect(r.status).toBe(200);
        return (await r.json()) as {
          users: { id: string; groups: string[] }[];
          next: string | null;
        };
      };
      expect((await list("?q=quill")).users.map((u) => u.id)).toEqual(["zq"]);
      expect((await list("?q=ZQ%40")).users.map((u) => u.id)).toEqual(["zq"]);
      const u2 = (await list("?q=0002")).users;
      expect(u2).toEqual([
        expect.objectContaining({
          id: U2,
          email: `${U2}@x.test`,
          groups: expect.any(Array),
          syncedAt: expect.any(String),
        }),
      ]);
      expect((await list("?q=%25")).users).toEqual([]);
      const first = await list("?q=bulk");
      expect(first.users).toHaveLength(50);
      const second = await list(
        `?q=bulk&cursor=${encodeURIComponent(first.next as string)}`,
      );
      expect(second.users).toHaveLength(5);
      expect(second.next).toBeNull();
      const ids = new Set([...first.users, ...second.users].map((u) => u.id));
      expect(ids.size).toBe(55);
      const bad = await call("GET", "/api/admin/users?cursor=x");
      expect(bad.status).toBe(400);
    });

    test("groups list names and member counts", async () => {
      await call("POST", "/api/admin/sync");
      const r = await call("GET", "/api/admin/groups");
      expect(r.status).toBe(200);
      const { groups } = (await r.json()) as {
        groups: { name: string; members: number }[];
      };
      expect(groups.find((g) => g.name === "cowork_admins")).toEqual({
        name: "cowork_admins",
        friendlyName: "cowork_admins",
        members: 1,
      });
      // In Pocket ID with no members, so never in the synced table.
      expect(groups.find((g) => g.name === "cowork_empty")).toMatchObject({
        members: 0,
      });
    });

    test('adapter failure maps to 502 {error:"pocket_id_unavailable"}', async () => {
      deps.pocketId = {
        ...dir.admin,
        createUser: async () => {
          throw new PocketIdError(500);
        },
      };
      const r = await create("dee@x.test");
      expect(r.status).toBe(502);
      expect(await r.json()).toEqual({ error: "pocket_id_unavailable" });
      deps.pocketId = {
        ...dir.admin,
        listGroups: async () => {
          throw new TypeError("fetch failed");
        },
      };
      const put = await call("PUT", `/api/admin/users/${U2}/groups`, {
        groups: ["cowork_users"],
      });
      expect(put.status).toBe(502);
      deps.pocketId = {
        ...dir.admin,
        listUsers: async () => {
          throw new PocketIdError("timeout");
        },
      };
      const sync = await call("POST", "/api/admin/sync");
      expect(sync.status).toBe(502);
      expect(await sync.json()).toEqual({ error: "pocket_id_unavailable" });
    });

    test('Pocket ID 400 is 400 {error:"pocket_id_rejected"} with no upstream text', async () => {
      const lines: string[] = [];
      const log = deps.log;
      deps.log = (l) => lines.push(l);
      deps.pocketId = {
        ...dir.admin,
        createUser: async () => {
          throw new PocketIdError(400, "upstream detail");
        },
      };
      try {
        const r = await create("eve@x.test");
        expect(r.status).toBe(400);
        expect(await r.json()).toEqual({ error: "pocket_id_rejected" });
        expect(lines).toContain("error: pocket_id 400");
      } finally {
        deps.log = log;
      }
    });

    test("implausible sync is 409 sync_implausible", async () => {
      deps.pocketId = {
        ...dir.admin,
        listUsers: async () => [pocketUser(U1, { groups: ["cowork_eng"] })],
      };
      const r = await call("POST", "/api/admin/sync");
      expect(r.status).toBe(409);
      expect(await r.json()).toEqual({ error: "sync_implausible" });
      expect(await lastAuditOf(db, "admin.sync")).toMatchObject({
        actorSub: U1,
        result: "error",
        after: { error: "sync_implausible" },
      });
    });

    test("sync answers the counts and audits admin.sync", async () => {
      const r = await call("POST", "/api/admin/sync");
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ ok: true, users: 2 });
      expect(await lastAuditOf(db, "admin.sync")).toMatchObject({
        result: "ok",
      });
    });
  },
  {
    idp: [
      {
        sub: U1,
        email: `${U1}@x.test`,
        name: U1,
        groups: ["cowork_users", "cowork_admins"],
      },
      {
        sub: UPPERABLE,
        email: "upper@x.test",
        name: "Upper",
        groups: ["cowork_users", "cowork_admins"],
      },
    ],
  },
);
