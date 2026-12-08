// Copied from AI-OS-MultiUser apps/web/vitest.config.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { defineConfig, mergeConfig } from "vitest/config";
import base from "../../vitest.base.js";

export default mergeConfig(
  base,
  defineConfig({
    test: {
      environment: "jsdom",
      include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    },
  }),
);
