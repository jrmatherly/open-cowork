// Copied from AI-OS-MultiUser vitest.base.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

/** What every package's tests need. Each vitest.config.ts merges it; packages/core/src/repo-rules.test.ts checks they do. */
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, "dist/**"],
    // Every test's temp files go in one folder that the run removes.
    globalSetup: [
      fileURLToPath(new URL("./vitest.tmp.ts", import.meta.url)),
      // new code: names this run's test databases and drops them when it ends.
      fileURLToPath(
        new URL("./packages/core/src/testing/db-run.ts", import.meta.url),
      ),
    ],
    // PGlite set-up in beforeAll is CPU-bound: about 3 s at load 6, and past
    // Vitest's 10 s default at load 18 and on CI's two cores.
    hookTimeout: 60_000,
    // new code: Postgres runs in a small VM; more workers time out its tests (measured 2026-12-16).
    maxWorkers: 4,
  },
});
