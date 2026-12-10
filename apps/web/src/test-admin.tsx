import { act } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { vi } from "vitest";
import { routes } from "./routes";
import { renderInto } from "./test-render";

export const ME = {
  user: { id: "u1", email: "a@x", name: "A" },
  isAdmin: true,
  groups: ["cowork_admins"],
};

/** Answers each path from `bodies` (a function makes a fresh Response per call); records every request. */
export function serve(bodies: Record<string, unknown>) {
  const calls: Request[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const req = new Request(new URL(input, "http://admin.test"), init);
      calls.push(req);
      const entry = bodies[`${req.method} ${new URL(req.url).pathname}`];
      const body = typeof entry === "function" ? await entry() : entry;
      if (body instanceof Response) return body;
      return Response.json(body ?? { error: "not_found" }, {
        status: body === undefined ? 404 : 200,
      });
    }),
  );
  return calls;
}

export async function at(path: string) {
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  const { container } = renderInto(<RouterProvider router={router} />);
  await act(async () => {});
  return container;
}

/** The button whose accessible name (its aria-label, else its text) is `label`. */
export const button = (c: HTMLElement, label: string) =>
  [...c.querySelectorAll("button")].find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === label,
  ) as HTMLButtonElement;

/** A refusal in this server's `{error, message?}` shape. */
export const refuse = (status: number, error: string, message?: string) =>
  Response.json({ error, message }, { status });

export const noContent = () => new Response(null, { status: 204 });

/** The recorded requests that are not GETs. */
export const writes = (calls: Request[]) =>
  calls.filter((r) => r.method !== "GET");

/** The first table body row whose text contains `text`. */
export const row = (c: HTMLElement, text: string) =>
  [...c.querySelectorAll("tbody tr")].find((r) =>
    r.textContent?.includes(text),
  ) as HTMLTableRowElement;

/** Stubs `window.confirm` to answer `answer`; returns the mock. */
export const confirmWith = (answer: boolean) => {
  const confirm = vi.fn((_text: string) => answer);
  vi.stubGlobal("confirm", confirm);
  return confirm;
};

export const alertText = (c: HTMLElement) =>
  [...c.querySelectorAll('[role="alert"]')].map((e) => e.textContent);

export const statusText = (c: HTMLElement) =>
  [...c.querySelectorAll('[role="status"]')].map((e) => e.textContent);

/** The form whose accessible name (aria-label, else its aria-labelledby text) is `name`. */
export const form = (c: HTMLElement, name: string) =>
  [...c.querySelectorAll("form")].find(
    (f) =>
      (f.getAttribute("aria-label") ??
        document.getElementById(f.getAttribute("aria-labelledby") ?? "")
          ?.textContent) === name,
  ) ?? null;

export const field = (c: HTMLElement, name: string, input: string) =>
  form(c, name)?.querySelector(`[name="${input}"]`) as HTMLInputElement;

export function cleanup() {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
}
