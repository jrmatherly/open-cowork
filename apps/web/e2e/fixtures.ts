import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";

const env = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is unset: run through playwright test`);
  return v;
};

/** The public host, `http://localhost:<port>`. */
export const PUBLIC_URL = env("E2E_PUBLIC_URL");
/** The admin host, `http://127.0.0.1:<port>`. */
export const ADMIN_URL = env("E2E_ADMIN_URL");

/**
 * Signs `user` in on `base` through the mock Pocket ID and lands on `next`.
 * The browser's /auth/sign-in sends no login_hint and a route never sees a
 * redirect's target, so sign-in starts through the context's own request
 * client (same cookie jar) and the browser follows the authorize URL with a
 * login_hint added.
 */
export async function signIn(
  page: Page,
  base: string,
  user: { sub: string },
  next: string,
): Promise<void> {
  const started = await page.request.get(
    `${base}/auth/sign-in?next=${encodeURIComponent(next)}`,
    { maxRedirects: 0 },
  );
  expect(started.status()).toBe(302);
  const authorize = new URL(started.headers().location ?? "");
  authorize.searchParams.set("login_hint", user.sub);
  await page.goto(authorize.href);
  await page.waitForURL(`${base}${next}`);
}

/** No axe violations and no sideways scroll, at the current size and at a phone's width. */
export async function expectAccessible(page: Page): Promise<void> {
  const size = page.viewportSize();
  for (const width of [size?.width ?? 1280, 390]) {
    await page.setViewportSize({ width, height: size?.height ?? 720 });
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
  }
  if (size !== null) await page.setViewportSize(size);
}

/** The default budget both specs PUT to /api/admin/budgets/default. */
export const DEFAULT_BUDGET = { weeklyUsd: 75, dailyUsd: 30 };

/** An admin API call with the browser's cookies, as the portal's client sends it. */
export async function adminApi(
  page: Page,
  method: "POST" | "PUT",
  path: string,
  data: unknown,
): Promise<unknown> {
  const r = await page.request.fetch(`${ADMIN_URL}${path}`, {
    method,
    headers: { origin: ADMIN_URL, "content-type": "application/json" },
    data,
  });
  expect(r.ok(), `${method} ${path} answered ${r.status()}`).toBe(true);
  return r.status() === 204 ? null : r.json();
}
