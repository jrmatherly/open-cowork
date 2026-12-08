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
  expect(new URL(first.url).pathname).toBe("/api/users");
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
