// Copied from AI-OS-MultiUser packages/core/src/testing/env.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.

/** Every variable that switches a test suite on. turbo.json must pass each one, and CI. */
export const TEST_ENV = ["TEST_PG_URL"] as const;

/**
 * The variable's value, or undefined when the suite it gates should skip.
 * In CI a missing one throws: a name lost from ci.yml or turbo.json would
 * otherwise skip the suite and leave the run green.
 */
export function testEnv(name: (typeof TEST_ENV)[number]): string | undefined {
  const value = process.env[name];
  if (!value && process.env.CI) throw new Error(`CI must set ${name}`);
  return value || undefined;
}
