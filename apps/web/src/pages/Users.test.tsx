import { act } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { routes } from "../routes";
import { renderInto } from "../test-render";

const ME = {
  user: { id: "u1", email: "a@x", name: "A" },
  isAdmin: true,
  groups: ["cowork_admins"],
};
const GROUPS = {
  groups: [
    { name: "cowork_users", friendlyName: "Users", members: 1 },
    { name: "eng", friendlyName: "Engineering", members: 0 },
  ],
};
const BEA = {
  id: "u2",
  email: "bea@x.test",
  name: "Bea",
  status: "active",
  groups: ["cowork_users"],
  lastLoginAt: null,
  syncedAt: "2026-12-10T00:00:00.000Z",
};

/** Answers each admin API path from `bodies`; records every request. */
function serve(bodies: Record<string, unknown>) {
  const calls: Request[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const req = new Request(new URL(input, "http://admin.test"), init);
      calls.push(req);
      const body = bodies[`${req.method} ${new URL(req.url).pathname}`];
      if (body instanceof Response) return body;
      return Response.json(body ?? { error: "not_found" }, {
        status: body === undefined ? 404 : 200,
      });
    }),
  );
  return calls;
}

async function at(path: string) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const { container } = renderInto(<RouterProvider router={router} />);
  await act(async () => {});
  return container;
}

const button = (c: HTMLElement, text: string) =>
  [...c.querySelectorAll("button")].find(
    (b) => b.textContent === text,
  ) as HTMLButtonElement;

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("Users page lists users and opens the group editor", async () => {
  const calls = serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/users": { users: [BEA], next: null },
    "GET /api/admin/groups": GROUPS,
    "PUT /api/admin/users/u2/groups": { synced: true },
  });
  const c = await at("/admin/users");
  expect(c.querySelector("h1")?.textContent).toBe("Users & Groups");
  expect(
    [...c.querySelectorAll("tbody td")].map((td) => td.textContent),
  ).toEqual([
    "bea@x.test",
    "Bea",
    "active",
    "cowork_users",
    "Never",
    "Edit groups",
  ]);

  const edit = button(c, "Edit groups");
  expect(edit.getAttribute("aria-label")).toBe("Edit groups for bea@x.test");
  await act(async () => edit.click());
  const editor = c.querySelector("form[aria-labelledby]");
  const heading = document.getElementById(
    editor?.getAttribute("aria-labelledby") ?? "",
  );
  expect(heading?.textContent).toBe("Groups for bea@x.test");
  expect(document.activeElement).toBe(heading);
  expect(editor?.querySelector("fieldset legend")?.textContent).toBe("Groups");
  const boxes = [
    ...(editor?.querySelectorAll<HTMLInputElement>("input[type=checkbox]") ??
      []),
  ];
  expect(boxes.map((b) => [b.value, b.checked])).toEqual([
    ["cowork_users", true],
    ["eng", false],
  ]);
  (boxes[1] as HTMLInputElement).click();
  await act(async () => button(c, "Save groups").click());
  const put = calls.find((r) => r.method === "PUT") as Request;
  expect(await put.json()).toEqual({ groups: ["cowork_users", "eng"] });
  expect(c.querySelector("form[aria-labelledby]")).toBeNull();
  expect(document.activeElement).toBe(button(c, "Edit groups"));
  expect(c.querySelector('[role="status"]')?.textContent).toBe(
    "Groups saved for bea@x.test.",
  );
});

it("Users page with no users offers Sync now", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/users": { users: [], next: null },
    "GET /api/admin/groups": { groups: [] },
  });
  const c = await at("/admin/users");
  expect(c.textContent).toContain("No users synced yet");
  const sync = vi.fn(async () =>
    Response.json({ error: "sync_running" }, { status: 409 }),
  );
  vi.stubGlobal("fetch", sync);
  await act(async () => button(c, "Sync now").click());
  expect(sync).toHaveBeenCalledWith(
    "/api/admin/sync",
    expect.objectContaining({ method: "POST" }),
  );
  expect(c.querySelector('[role="alert"]')?.textContent).toBe(
    "A sync is already running. Try again shortly.",
  );
});

it("Users page keeps the user list when the groups call fails", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/users": { users: [BEA], next: null },
    "GET /api/admin/groups": Response.json(
      { error: "pocket_id_unavailable" },
      { status: 502 },
    ),
  });
  const c = await at("/admin/users");
  expect(c.querySelector("tbody td")?.textContent).toBe("bea@x.test");
  expect(c.querySelector('[role="alert"]')?.textContent).toBe(
    "Groups: Pocket ID did not answer. Try again shortly.",
  );
});

it("Users page returns focus to Edit groups on Cancel", async () => {
  serve({
    "GET /api/admin/me": ME,
    "GET /api/admin/users": { users: [BEA], next: null },
    "GET /api/admin/groups": GROUPS,
  });
  const c = await at("/admin/users");
  await act(async () => button(c, "Edit groups").click());
  await act(async () => button(c, "Cancel").click());
  expect(c.querySelector("form[aria-labelledby]")).toBeNull();
  expect(document.activeElement).toBe(button(c, "Edit groups"));
});
