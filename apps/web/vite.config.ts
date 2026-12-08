// Copied from AI-OS-MultiUser apps/web/vite.config.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  // new code: the server serves the portal under /admin/.
  base: "/admin/",
  plugins: [react()],
  // A data: URL would break img-src 'self' and font-src under default-src 'self'.
  build: { assetsInlineLimit: 0 },
});
