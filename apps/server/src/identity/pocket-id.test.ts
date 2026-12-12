import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { fakeFetch, ISS, U2, U3 } from "../testing/identity.js";
import { createPocketIdAdmin } from "./pocket-id.js";

type Page = {
  data: unknown[];
  pagination: { totalPages: number; totalItems: number; currentPage: number };
};
const fixture = (name: string): Page =>
  JSON.parse(
    readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"),
  );
const page1 = fixture("pocket-users-page1");
const page2 = fixture("pocket-users-page2");

test("adapter pages, sorts, maps names and sends X-API-Key", async () => {
  const calls: Request[] = [];
  const admin = createPocketIdAdmin({
    issuer: ISS,
    apiKey: "k",
    fetch: fakeFetch(calls, [page1, page2]),
  });
  const users = await admin.listUsers();
  const q = (r: Request) => new URL(r.url).searchParams;
  expect(calls.map((r) => q(r).get("pagination[page]"))).toEqual(["1", "2"]);
  const first = calls[0] as Request;
  expect(new URL(first.url).pathname).toBe("/api/admin/users");
  expect(q(first).get("pagination[limit]")).toBe("100");
  expect(q(first).get("sort[column]")).toBe("createdAt");
  expect(q(first).get("sort[direction]")).toBe("asc");
  expect(first.headers.get("x-api-key")).toBe("k");
  expect(users).toHaveLength(4);
  expect(users.find((u) => u.id === U2)).toMatchObject({
    name: "Bea Ng",
    groups: [
      { id: "g-cowork_users", name: "cowork_users" },
      { id: "g-cowork_admins", name: "cowork_admins" },
    ],
  });
  const u3 = users.find((u) => u.id === U3);
  expect(u3?.name).toBe(u3?.username);
  expect(u3?.email).toBeNull();
});

test("adapter throws when pages overlap or totalItems disagrees", async () => {
  const dup = createPocketIdAdmin({
    issuer: ISS,
    apiKey: "k",
    fetch: fakeFetch(
      [],
      [
        page1,
        { ...page1, pagination: { ...page1.pagination, currentPage: 2 } },
      ],
    ),
  });
  await expect(dup.listUsers()).rejects.toMatchObject({
    status: "inconsistent",
  });
});

test.each([
  [401, "not_signed_in"],
  [403, "forbidden"],
  [429, "rate_limited"],
])("adapter throws PocketIdError on %i", async (status, code) => {
  const a = createPocketIdAdmin({
    issuer: ISS,
    apiKey: "k",
    fetch: async () => Response.json({ error: "x", code }, { status }),
  });
  await expect(a.listUsers()).rejects.toMatchObject({ status, code });
});

test("adapter throws PocketIdError on timeout", async () => {
  const a = createPocketIdAdmin({
    issuer: ISS,
    apiKey: "k",
    timeoutMs: 10,
    fetch: (_, init) =>
      new Promise((_, rej) => {
        const signal = init?.signal as AbortSignal;
        signal.addEventListener("abort", () => rej(signal.reason));
      }),
  });
  await expect(a.listUsers()).rejects.toMatchObject({ status: "timeout" });
});

test("adapter throws when the answered page is not the requested one", async () => {
  const stuck = createPocketIdAdmin({
    issuer: ISS,
    apiKey: "k",
    fetch: async () => Response.json(page1),
  });
  await expect(stuck.listUsers()).rejects.toMatchObject({
    status: "inconsistent",
  });
});

test("adapter throws PocketIdError when reading the body times out", async () => {
  const a = createPocketIdAdmin({
    issuer: ISS,
    apiKey: "k",
    timeoutMs: 10,
    fetch: async (_, init) => {
      const signal = init?.signal as AbortSignal;
      const body = new ReadableStream({
        start(c) {
          signal.addEventListener("abort", () => c.error(signal.reason));
        },
      });
      return new Response(body, { status: 200 });
    },
  });
  await expect(a.listUsers()).rejects.toMatchObject({ status: "timeout" });
});

test("adapter reads userGroups: null as no groups", async () => {
  const [first, ...rest] = page1.data as Record<string, unknown>[];
  const page = {
    data: [{ ...first, userGroups: null }, ...rest],
    pagination: {
      totalPages: 1,
      totalItems: page1.data.length,
      currentPage: 1,
    },
  };
  const admin = createPocketIdAdmin({
    issuer: ISS,
    apiKey: "k",
    fetch: fakeFetch([], [page]),
  });
  const users = await admin.listUsers();
  expect(users.find((u) => u.id === first?.id)?.groups).toEqual([]);
});

test("createUser posts the user with its groups and returns the id", async () => {
  const calls: Request[] = [];
  const a = createPocketIdAdmin({
    issuer: ISS,
    apiKey: "k",
    fetch: async (input, init) => {
      calls.push(new Request(input, init));
      return Response.json({ id: U2, username: "ann" }, { status: 201 });
    },
  });
  const user = {
    email: "ann@x.test",
    firstName: "Ann",
    lastName: "Lee",
    username: "ann",
    userGroupIds: ["g1"],
  };
  expect(await a.createUser(user)).toEqual({ id: U2 });
  const req = calls[0] as Request;
  expect([req.method, new URL(req.url).pathname]).toEqual([
    "POST",
    "/api/admin/users",
  ]);
  expect(req.headers.get("x-api-key")).toBe("k");
  expect(req.headers.get("content-type")).toBe("application/json");
  expect(await req.json()).toEqual({ ...user, displayName: "Ann Lee" });
});

test("createUser sends a displayName with no trailing space when lastName is empty", async () => {
  const bodies: unknown[] = [];
  const a = createPocketIdAdmin({
    issuer: ISS,
    apiKey: "k",
    fetch: async (input, init) => {
      bodies.push(await new Request(input, init).json());
      return Response.json({ id: U2 }, { status: 201 });
    },
  });
  await a.createUser({
    email: "a@x.test",
    firstName: "Ann",
    lastName: "",
    username: "a",
    userGroupIds: [],
  });
  expect(bodies[0]).toMatchObject({ displayName: "Ann" });
});

test("createUser throws inconsistent when the answer has no id", async () => {
  for (const body of [{}, { id: "" }, { id: 7 }, { id: "u-1" }]) {
    const a = createPocketIdAdmin({
      issuer: ISS,
      apiKey: "k",
      fetch: async () => Response.json(body, { status: 201 }),
    });
    await expect(
      a.createUser({
        email: "a@x.test",
        firstName: "A",
        lastName: "",
        username: "a",
        userGroupIds: [],
      }),
    ).rejects.toMatchObject({ status: "inconsistent" });
  }
});

test("createUser throws PocketIdError 409 with the property in use", async () => {
  for (const property of ["email", "username"]) {
    const a = createPocketIdAdmin({
      issuer: ISS,
      apiKey: "k",
      // Pocket ID v3.0.0's problem-details body (middleware/error_handler.go, dto.ProblemDto).
      fetch: async () =>
        Response.json(
          {
            title: "Conflict",
            status: 409,
            detail: `${property} is already in use`,
            code: "already_in_use",
            details: { property },
            request_id: "r1",
          },
          {
            status: 409,
            headers: { "content-type": "application/problem+json" },
          },
        ),
    });
    await expect(
      a.createUser({
        email: "a@x.test",
        firstName: "A",
        lastName: "",
        username: "a",
        userGroupIds: [],
      }),
    ).rejects.toMatchObject({ status: 409, code: "already_in_use", property });
  }
});

test("listGroups pages through /api/admin/user-groups", async () => {
  const calls: Request[] = [];
  const g = (n: number) => ({
    id: `g${n}`,
    name: `n${n}`,
    friendlyName: `F${n}`,
    userCount: 0,
  });
  const a = createPocketIdAdmin({
    issuer: ISS,
    apiKey: "k",
    fetch: fakeFetch(calls, [
      {
        data: [g(1)],
        pagination: { totalPages: 2, totalItems: 2, currentPage: 1 },
      },
      {
        data: [g(2)],
        pagination: { totalPages: 2, totalItems: 2, currentPage: 2 },
      },
    ]),
  });
  expect(await a.listGroups()).toEqual([
    { id: "g1", name: "n1", friendlyName: "F1" },
    { id: "g2", name: "n2", friendlyName: "F2" },
  ]);
  expect(calls.map((r) => new URL(r.url).pathname)).toEqual([
    "/api/admin/user-groups",
    "/api/admin/user-groups",
  ]);
});

test("setUserGroups puts the group ids", async () => {
  const calls: Request[] = [];
  const a = createPocketIdAdmin({
    issuer: ISS,
    apiKey: "k",
    fetch: async (input, init) => {
      calls.push(new Request(input, init));
      return Response.json({});
    },
  });
  await a.setUserGroups(U2, ["g1", "g2"]);
  const req = calls[0] as Request;
  expect([req.method, new URL(req.url).pathname]).toEqual([
    "PUT",
    `/api/admin/users/${U2}/user-groups`,
  ]);
  expect(await req.json()).toEqual({ userGroupIds: ["g1", "g2"] });
});

test("setUserGroups refuses an id that is not one, before any call", async () => {
  let called = false;
  const a = createPocketIdAdmin({
    issuer: ISS,
    apiKey: "k",
    fetch: async () => {
      called = true;
      return Response.json({});
    },
  });
  for (const id of ["..", ".", "a/b", "u 1", "", "abc", "u-1", `${U2}x`]) {
    await expect(a.setUserGroups(id, [])).rejects.toMatchObject({
      status: 404,
    });
  }
  expect(called).toBe(false);
});

test("getUser reads one user and refuses an id that is not one", async () => {
  const calls: string[] = [];
  const a = createPocketIdAdmin({
    issuer: ISS,
    apiKey: "k",
    fetch: async (input) => {
      calls.push(new URL(String(input)).pathname);
      return Response.json({
        id: U2,
        email: "a@x.test",
        username: "a",
        firstName: "A",
        lastName: "",
        disabled: false,
        userGroups: [{ id: "g1", name: "n1", friendlyName: "F1" }],
      });
    },
  });
  expect((await a.getUser(U2.toUpperCase())).groups).toEqual([
    { id: "g1", name: "n1", friendlyName: "F1" },
  ]);
  await expect(a.getUser("..")).rejects.toMatchObject({ status: 404 });
  await expect(a.getUser("abc")).rejects.toMatchObject({ status: 404 });
  expect(calls).toEqual([`/api/admin/users/${U2.toUpperCase()}`]);
});

test("a key without the scope surfaces as PocketIdError 403 forbidden", async () => {
  // Pocket ID v3.0.0 answers a key lacking users:read this way (authz, dto.ProblemDto).
  const a = createPocketIdAdmin({
    issuer: ISS,
    apiKey: "k",
    fetch: async () =>
      Response.json(
        {
          title: "Forbidden",
          status: 403,
          detail: "forbidden",
          code: "forbidden",
        },
        {
          status: 403,
          headers: { "content-type": "application/problem+json" },
        },
      ),
  });
  await expect(a.listUsers()).rejects.toMatchObject({
    status: 403,
    code: "forbidden",
  });
});
