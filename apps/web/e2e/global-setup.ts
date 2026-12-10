// Copied from AI-OS-MultiUser apps/web/e2e/global-setup.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
// new code: the server runs in this process, on PGlite or (with TEST_PG_URL) a fresh PostgreSQL database, instead of spawning dist/main.js.
import { startE2eServer } from "@open-cowork/server/testing/e2e";

export default async function globalSetup() {
  const server = await startE2eServer();
  // new code: the workers inherit these; the port is free-picked, so there is no fixed baseURL.
  process.env.E2E_PUBLIC_URL = server.publicUrl;
  process.env.E2E_ADMIN_URL = server.adminUrl;
  return async () => {
    await server.stop();
  };
}
