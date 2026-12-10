// Copied from AI-OS-MultiUser apps/web/playwright.config.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { defineConfig, devices } from "@playwright/test";

// One worker: the tests share the seeded servers and change their data.
export default defineConfig({
  testDir: "e2e",
  testMatch: "**/*.spec.ts",
  globalSetup: "./e2e/global-setup.ts",
  workers: 1,
  // new code: admin.spec.ts's first test needs a fresh server, so a retry would fail on the state its first attempt left.
  retries: 0,
  forbidOnly: !!process.env.CI,
  reporter: "list",
  // new code: no baseURL, since global set-up picks the port after this is read; specs use E2E_PUBLIC_URL and E2E_ADMIN_URL.
  use: { ...devices["Desktop Chrome"], trace: "retain-on-failure" },
  projects: [{ name: "chromium" }],
});
