// Copied from AI-OS-MultiUser apps/server/src/main.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import {
  type Config,
  type Db,
  loadConfig,
  openDatabase,
} from "@open-cowork/core";
import { createAuth } from "./auth/auth.js";
import type { ServerDeps } from "./deps.js";
import { createApp } from "./http/app.js";
import { closeWithin, trackRequests } from "./http/close.js";
import type { PocketClaims } from "./identity/claims.js";
import { ensureOrg, recordLogin } from "./identity/login.js";
import { createPocketIdAdmin } from "./identity/pocket-id.js";
import { startDirectorySync } from "./identity/sync.js";
import { migrateAll } from "./migrate-all.js";

// new code: inside Kubernetes' default 30-second termination grace.
const STOP_GRACE_MS = 25_000;

/** The deployed wiring. */
export function buildDeps(
  config: Config,
  db: Db,
  log: (line: string) => void,
): ServerDeps {
  const now = Date.now;
  // new code: every sign-in records its login; the admin host gets a second instance with its own cookies.
  const onLogin = (c: PocketClaims) => recordLogin({ config, db, log, now }, c);
  const auth = createAuth({
    config,
    db,
    log,
    baseURL: config.publicUrl,
    onLogin,
  });
  const adminAuth = createAuth({
    config,
    db,
    log,
    baseURL: config.adminUrl,
    cookiePrefix: "ocw-admin",
    onLogin,
  });
  // new code: P2's Pocket ID admin API.
  const pocketId = createPocketIdAdmin({
    issuer: config.pocketId.issuer,
    apiKey: config.pocketId.apiKey,
  });
  // new code: P5, P7 and P8 push their revocation handlers.
  return { config, db, auth, adminAuth, log, now, accessRevoked: [], pocketId };
}

/** Migrates, starts the server and stops it on SIGINT or SIGTERM. */
export async function run(): Promise<void> {
  // As process 1 in a container, node ignores a signal it has no handler for, so a pod
  // deleted before the listener exists would wait out its whole grace period.
  const early = () => process.exit(0);
  process.once("SIGINT", early);
  process.once("SIGTERM", early);
  const log = (line: string) => console.log(line);
  const config = loadConfig();
  // new code: one role and one database URL, so the server migrates on every start under migrate's lock.
  const db = await openDatabase({ url: config.databaseUrl });
  await migrateAll(db, config);
  // new code: the one org exists before the first request.
  await ensureOrg(db, config.org);
  const deps = buildDeps(config, db, log);
  const server = serve(
    { fetch: createApp(deps).fetch, port: config.port },
    () => log(`listening :${config.port}`),
  );
  // Not HTTP/2: serve() makes that only when given a createServer of its own.
  trackRequests(server as Server);
  // new code: P2's directory sync, stopped before the server closes.
  const stopSync = startDirectorySync(deps);
  const stop = () => {
    stopSync();
    // Requests under way may finish. A connection that carries none ends at
    // once: a browser's spare one would hold the process until it let go.
    void closeWithin(server, STOP_GRACE_MS)
      .catch(() => {})
      .then(() => db.close())
      .then(() => process.exit(0));
  };
  process.off("SIGINT", early);
  process.off("SIGTERM", early);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await run();
}
