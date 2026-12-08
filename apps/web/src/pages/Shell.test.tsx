// Copied from AI-OS-MultiUser apps/web/src/pages/Shell.test.tsx @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { act } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, expect, it } from "vitest";
import { routes } from "../routes";
import { renderInto } from "../test-render";

afterEach(() => {
  document.body.replaceChildren();
});

it("Shell renders the nav and the NotFound page at /admin/nope", async () => {
  const router = createMemoryRouter(routes, {
    initialEntries: ["/admin/nope"],
  });
  const { container } = renderInto(<RouterProvider router={router} />);
  await act(async () => {});
  const nav = container.querySelector('nav[aria-label="Main"]');
  expect(nav).not.toBeNull();
  expect(
    [...(nav?.querySelectorAll("a") ?? [])].map((a) => a.getAttribute("href")),
  ).toContain("/admin");
  expect(container.querySelector("h1")?.textContent).toBe("Not found");
});
