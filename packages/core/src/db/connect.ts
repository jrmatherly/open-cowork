// Copied from AI-OS-MultiUser packages/core/src/db/connect.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { type Dialect, Kysely, PGliteDialect, PostgresDialect } from "kysely";
import pg from "pg";
import type { Database } from "./schema.js";

export type Db = {
  kysely: Kysely<Database>;
  engine: "postgres" | "pglite";
  /** For Better Auth: the same pool or PGlite instance, so callers never import kysely. */
  authDialect: Dialect;
  close(): Promise<void>;
};

const CONNECT_TIMEOUT_MS = 10_000;

// new code: one handle per URL or PGlite folder, instead of AI-OS's config-driven app/owner/auth pools.
export async function openDatabase(
  opts: { url: string; poolMax?: number } | { pglite: string },
): Promise<Db> {
  return "url" in opts
    ? openPostgres(opts.url, opts.poolMax)
    : openPglite(opts.pglite);
}

async function openPglite(dir: string): Promise<Db> {
  // new code: loaded only here, so the production image (no devDependencies) never needs PGlite.
  const { PGlite } = await import("@electric-sql/pglite");
  const pglite = new PGlite(dir);
  await pglite.waitReady;
  const kysely = new Kysely<Database>({
    dialect: new PGliteDialect({ pglite }),
  });
  let closed = false;
  return {
    kysely,
    engine: "pglite",
    authDialect: new PGliteDialect({ pglite }),
    async close() {
      if (closed) return;
      closed = true;
      // Closes the PGlite instance that authDialect shares too.
      await kysely.destroy();
    },
  };
}

async function openPostgres(url: string, poolMax?: number): Promise<Db> {
  const pool = new pg.Pool({
    connectionString: url,
    // new code: pool size from DATABASE_POOL_MAX; other callers keep pg's default of 10.
    max: poolMax,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });
  // Without a listener, an idle client dropped by the server (restart, idle
  // timeout) is an unhandled 'error' that exits the process. The pool then
  // opens a new client on the next query. Only the code is logged, never the URL.
  // new code: each client has the listener, because the pool's covers idle
  // clients only, and a transaction that waits for a vendor has no query running
  // to take the error. Its next query rejects. One drop can emit two errors.
  pool.on("connect", (client) => {
    let logged = false;
    client.on("error", (err: Error & { code?: string }) => {
      if (logged) return;
      logged = true;
      console.error(`database: connection lost (${err.code ?? "no code"})`);
    });
  });
  // new code: the client's listener has already logged it.
  pool.on("error", () => {});
  const kysely = new Kysely<Database>({
    dialect: new PostgresDialect({ pool }),
  });
  let closed = false;
  return {
    kysely,
    engine: "postgres",
    authDialect: new PostgresDialect({ pool }),
    async close() {
      if (closed) return;
      closed = true;
      // Ends the pool that authDialect shares too.
      await kysely.destroy();
    },
  };
}
