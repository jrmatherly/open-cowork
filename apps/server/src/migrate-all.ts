// Copied from AI-OS-MultiUser apps/server/src/migrate-all.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { fileURLToPath } from "node:url";
import {
  type Config,
  type Db,
  loadConfig,
  migrate,
  openDatabase,
} from "@open-cowork/core";
import { getMigrations } from "better-auth/db/migration";
import { createAuth } from "./auth/auth.js";

const CREATE_AUTH_SCHEMA = 'create schema if not exists "auth"';
// What Better Auth 1.7.29 emits for schema auth. Anything else stops the
// migration, so an upgrade that changes the shape is read before it runs.
const EXPECTED =
  /^(create table "auth"\.|alter table "auth"\.|create (unique )?index "[^"]+" on "auth"\.)/;

/**
 * Better Auth's statements, checked. Each must touch schema auth only.
 */
export function authStatements(compiled: string): string[] {
  // compileMigrations joins statements with ";\n\n" and ends with ";".
  if (!compiled.endsWith(";")) throw new Error("Unexpected auth migration SQL");
  const body = compiled.slice(0, -1);
  const statements = body === "" ? [] : body.split(";\n\n");
  // new code: one role owns the database here, so it keeps the `create schema` AI-OS left to a superuser.
  const rest =
    statements[0] === CREATE_AUTH_SCHEMA ? statements.slice(1) : statements;
  for (const s of rest) {
    // compile() drops parameters, and a ";" means the split went wrong.
    if (!EXPECTED.test(s) || s.includes(";") || /\$\d/.test(s)) {
      throw new Error(`Unexpected auth migration statement: ${s.slice(0, 80)}`);
    }
  }
  return statements;
}

/**
 * Better Auth's own migrations, for `migrate` to run before ours. It reaches
 * the database only through `db.authDialect`: under PGlite, `migrate` holds
 * `db.kysely`'s one connection while this runs.
 */
export function authMigrationsFor(
  config: Config,
): (db: Db) => Promise<string[]> {
  return async (db) => {
    const auth = createAuth({ config, db, baseURL: config.publicUrl });
    // Leaves its Kysely open: the dialect's pool or instance belongs to `db`.
    const { compileMigrations } = await getMigrations(auth.options);
    return authStatements(await compileMigrations());
  };
}

/** Better Auth's tables in schema auth, then ours, under migrate's lock. */
export function migrateAll(db: Db, config: Config): Promise<void> {
  return migrate(db, { before: authMigrationsFor(config) });
}

// `node dist/migrate-all.js`: a one-shot migration.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // As process 1, node ignores an unhandled SIGTERM. Each migration is a transaction, so stopping is safe.
  process.once("SIGTERM", () => process.exit(143));
  const config = loadConfig();
  // new code: migrate takes the caller's Db, so this opens and closes one.
  const db = await openDatabase({ url: config.databaseUrl });
  try {
    await migrateAll(db, config);
  } finally {
    await db.close();
  }
}
