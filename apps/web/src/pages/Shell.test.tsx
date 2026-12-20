// Copied from AI-OS-MultiUser apps/web/src/pages/Shell.test.tsx @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { act } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { nav } from "../api/me";
import { routes } from "../routes";
import { alertText, button, refuse, serve, statusText } from "../test-admin";
import { renderInto } from "../test-render";

// new code: every test answers /api/admin/me from a stubbed fetch.
const ME = {
  user: { id: "u1", email: "a@x", name: "A" },
  isAdmin: true,
  groups: ["cowork_admins"],
};
const reply = (status: number, body: unknown) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      // Only /api/admin/me is stubbed; a page's own fetch gets a 404.
      url.endsWith("/api/admin/me")
        ? new Response(JSON.stringify(body), {
            status,
            headers: { "content-type": "application/json" },
          })
        : new Response(JSON.stringify({ error: "not_found" }), {
            status: 404,
            headers: { "content-type": "application/json" },
          }),
    ),
  );
async function at(path: string) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const { container } = renderInto(<RouterProvider router={router} />);
  await act(async () => {});
  return { container, router };
}
const navLinks = (container: HTMLElement) => [
  ...container.querySelectorAll('nav[aria-label="Main"] a'),
];

afterEach(() => {
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

it("Shell renders the nav and the NotFound page at /admin/nope", async () => {
  reply(200, ME);
  const { container } = await at("/admin/nope");
  expect(navLinks(container).map((a) => a.getAttribute("href"))).toContain(
    "/admin/users",
  );
  expect(container.querySelector("h1")?.textContent).toBe("Not found");
});

it("shows the ten admin pages in nav order", async () => {
  reply(200, ME);
  // A page still a stub, since this fetch answers ME to every path.
  const { container } = await at("/admin/audit");
  const links = navLinks(container);
  expect(links.map((a) => a.textContent)).toEqual([
    "Users & Groups",
    "Model keys & Budgets",
    "Usage",
    "Requests",
    "MCP Grants",
    "Upstream connections",
    "Workspaces",
    "Automations",
    "Org config",
    "Audit",
  ]);
  expect(links[0]?.getAttribute("href")).toBe("/admin/users");
});

it("/admin redirects to /admin/users", async () => {
  reply(200, ME);
  const { router } = await at("/admin");
  expect(router.state.location.pathname).toBe("/admin/users");
});

it("401 unauthorized sends the browser to sign-in", async () => {
  const go = vi.spyOn(nav, "signIn").mockImplementation(() => {});
  reply(401, { error: "unauthorized" });
  await at("/admin/users");
  expect(go).toHaveBeenCalledWith("/admin/users");
});

it("401 session_revoked shows access ended and does not redirect", async () => {
  const go = vi.spyOn(nav, "signIn").mockImplementation(() => {});
  reply(401, { error: "session_revoked" });
  const { container } = await at("/admin/users");
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Your access has ended",
  );
  expect(navLinks(container)).toEqual([]);
  expect(go).not.toHaveBeenCalled();
});

it("403 forbidden shows the not-admin notice and no nav", async () => {
  reply(403, { error: "forbidden" });
  const { container } = await at("/admin/users");
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "You are no longer an admin",
  );
  expect(navLinks(container)).toEqual([]);
});

// new code
it("a network failure on a later navigation keeps the page and nav", async () => {
  reply(200, ME);
  const { container, router } = await at("/admin/audit");
  // Only the shell's own check fails; the page's loads succeed.
  serve({
    "GET /api/admin/me": () => {
      throw new TypeError("offline");
    },
    "GET /api/admin/usage": { rows: [] },
    "GET /api/admin/budgets": { users: [] },
  });
  await act(async () => {
    await router.navigate("/admin/usage");
  });
  expect(navLinks(container)).toHaveLength(10);
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.querySelector("h1")?.textContent).toBe("Usage");
});

it("a 403 on a later navigation ends the page", async () => {
  reply(200, ME);
  const { container, router } = await at("/admin/users");
  reply(403, { error: "forbidden" });
  await act(async () => {
    await router.navigate("/admin/usage");
  });
  expect(navLinks(container)).toHaveLength(0);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "You are no longer an admin",
  );
});

// new code
it("a 500 with no message shows a fallback, inside main", async () => {
  reply(500, { error: "internal_error" });
  const { container } = await at("/admin/users");
  expect(container.querySelector('main [role="alert"]')?.textContent).toBe(
    "The admin portal could not load",
  );
});

it("loading is announced inside main", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise(() => {})),
  );
  const { container } = await at("/admin/users");
  expect(container.querySelector('main [role="status"]')).not.toBeNull();
});

it("a second 401 right after sign-in stops instead of looping", async () => {
  const go = vi.spyOn(nav, "signIn").mockImplementation(() => {});
  reply(401, { error: "unauthorized" });
  await at("/admin/users");
  expect(go).toHaveBeenCalledTimes(1);
  document.body.replaceChildren();
  const { container } = await at("/admin/users");
  expect(go).toHaveBeenCalledTimes(1);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Sign-in did not complete. Reload the page to try again.",
  );
  document.body.replaceChildren();
  await at("/admin/users");
  expect(go).toHaveBeenCalledTimes(2);
});

// new code
it("the first link skips to the main content", async () => {
  reply(200, ME);
  const { container } = await at("/admin/audit");
  const first = container.querySelector("a");
  expect(first?.textContent).toBe("Skip to content");
  expect(first?.getAttribute("href")).toMatch(/#main$/);
  expect(container.querySelector("#main")).not.toBeNull();
});

it("the title follows the page", async () => {
  reply(200, ME);
  await at("/admin/audit");
  expect(document.title).toBe("Audit · Open CoWork admin");
});

it("an unknown path has the plain title", async () => {
  reply(200, ME);
  await at("/admin/nope");
  expect(document.title).toBe("Open CoWork admin");
});

it("the header names the signed-in admin", async () => {
  reply(200, ME);
  const { container } = await at("/admin/audit");
  expect(container.querySelector("header")?.textContent).toContain(
    "Signed in as a@x",
  );
});

it("Sign out posts once and shows the signed-out page", async () => {
  const calls = serve({
    "GET /api/admin/me": ME,
    "POST /api/auth/sign-out": { success: true },
  });
  const { container } = await at("/admin/audit");
  await act(async () => button(container, "Sign out").click());
  expect(
    calls.filter(
      (r) =>
        r.method === "POST" && new URL(r.url).pathname === "/api/auth/sign-out",
    ),
  ).toHaveLength(1);
  expect(container.querySelector("main")?.textContent).toContain(
    "You are signed out of Open CoWork admin. Your organization sign-in may still be active, so signing in again can be immediate.",
  );
  expect(container.querySelector("main h1")?.textContent).toBe("Signed out");
  const signIn = container.querySelector("main a");
  expect(signIn?.textContent).toBe("Sign in");
  expect(signIn?.getAttribute("href")).toBe(
    "/auth/sign-in?next=%2Fadmin%2Faudit",
  );
  expect(navLinks(container)).toEqual([]);
  expect(document.activeElement).toBe(
    container.querySelector('main [role="status"]'),
  );
  expect(document.title).toBe("Open CoWork admin");
});

it("navigating after sign-out stays signed out", async () => {
  const go = vi.spyOn(nav, "signIn").mockImplementation(() => {});
  let signedIn = true;
  serve({
    "GET /api/admin/me": () => (signedIn ? ME : refuse(401, "unauthorized")),
    "POST /api/auth/sign-out": () => {
      signedIn = false;
      return { success: true };
    },
  });
  const { container, router } = await at("/admin/audit");
  await act(async () => button(container, "Sign out").click());
  await act(async () => {
    await router.navigate("/admin/usage");
  });
  expect(go).not.toHaveBeenCalled();
  expect(container.querySelector("main")?.textContent).toContain(
    "You are signed out",
  );
});

it("Sign out is disabled while the request is in flight", async () => {
  let finish = (_: unknown) => {};
  serve({
    "GET /api/admin/me": ME,
    "POST /api/auth/sign-out": () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  const { container } = await at("/admin/nope");
  await act(async () => button(container, "Sign out").click());
  expect(button(container, "Sign out").disabled).toBe(true);
  await act(async () => finish({ success: true }));
  expect(container.querySelector("main")?.textContent).toContain(
    "You are signed out",
  );
});

it("a failed sign-out says so", async () => {
  serve({
    "GET /api/admin/me": ME,
    "POST /api/auth/sign-out": () => refuse(500, "internal_error"),
  });
  // A path with no page loads of its own, so the only alert is the shell's.
  const { container } = await at("/admin/nope");
  await act(async () => button(container, "Sign out").click());
  expect(alertText(container)).toEqual(["Could not sign out. Try again."]);
  expect(navLinks(container)).toHaveLength(10);
  expect(statusText(container)).not.toContain("Loading");
});

it("after a failed sign-out, Sign out works again", async () => {
  let fail = true;
  serve({
    "GET /api/admin/me": ME,
    "POST /api/auth/sign-out": () =>
      fail ? refuse(500, "internal_error") : { success: true },
  });
  const { container } = await at("/admin/nope");
  await act(async () => button(container, "Sign out").click());
  expect(button(container, "Sign out").disabled).toBe(false);
  fail = false;
  await act(async () => button(container, "Sign out").click());
  expect(alertText(container)).toEqual([]);
  expect(container.querySelector("main h1")?.textContent).toBe("Signed out");
});

it("a check still running when sign-out finishes cannot sign the admin back in", async () => {
  const go = vi.spyOn(nav, "signIn").mockImplementation(() => {});
  let answer = (_: unknown) => {};
  let first = true;
  serve({
    "GET /api/admin/me": () => {
      if (first) {
        first = false;
        return ME;
      }
      return new Promise((resolve) => {
        answer = resolve;
      });
    },
    "POST /api/auth/sign-out": { success: true },
  });
  const { container, router } = await at("/admin/audit");
  await act(async () => {
    await router.navigate("/admin/usage");
  });
  await act(async () => button(container, "Sign out").click());
  await act(async () => answer(refuse(401, "unauthorized")));
  expect(go).not.toHaveBeenCalled();
  expect(container.querySelector("main")?.textContent).toContain(
    "You are signed out",
  );
});
