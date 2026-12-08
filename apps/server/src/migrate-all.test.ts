// Copied from AI-OS-MultiUser apps/server/src/migrate-all.test.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { randomUUID } from "node:crypto";
import { type Db, openDatabase } from "@open-cowork/core";
import {
  appliedCount,
  dropDatabase,
  freshDatabase,
  migrationCount,
  tablesIn,
  testConfig,
  testEnv,
} from "@open-cowork/core/testing";
import { describe, expect, it } from "vitest";
import { authStatements, migrateAll } from "./migrate-all.js";

const schema = 'create schema if not exists "auth"';
const create = 'create table "auth"."user" ("id" text not null primary key)';
const index = 'create index "user_idx" on "auth"."user" ("id")';

// new code: one role owns the database, so the create schema stays.
it("keeps the leading create schema and the rest", () => {
  expect(authStatements(`${schema};\n\n${create};\n\n${index};`)).toEqual([
    schema,
    create,
    index,
  ]);
});

it("has nothing to run when Better Auth has nothing to do", () => {
  expect(authStatements(";")).toEqual([]);
});

it("refuses any other create schema", () => {
  expect(() => authStatements(`${create};\n\ncreate schema "other";`)).toThrow(
    /Unexpected/,
  );
});

it("refuses a statement outside schema auth", () => {
  expect(() =>
    authStatements('create table "public"."x" ("id" text);'),
  ).toThrow(/Unexpected/);
});

// A whole migration, which other suites run in a hook with the hook's 60 seconds.
const MIGRATION_MS = 60_000;

const AUTH_TABLES = ["account", "rateLimit", "session", "user", "verification"];

// new code: AI-OS migrated from a config; here migrateAll takes an open Db.
/** Runs migrateAll twice on a fresh, empty database. The second run finds schema auth complete. */
async function migrateTwice(db: Db, config = testConfig) {
  await migrateAll(db, config);
  await migrateAll(db, config);
  expect(await tablesIn(db, "auth")).toEqual(AUTH_TABLES);
  const app = await tablesIn(db, "app");
  expect(app).toContain("users");
  expect(app).toContain("audit_log");
  expect(await appliedCount(db)).toBe(migrationCount);
}

describe("migrateAll creates auth.user, auth.session, auth.account, auth.verification, auth.rateLimit and app.*, and reruns clean", () => {
  it(
    "pglite",
    async () => {
      const db = await openDatabase({ pglite: `memory://${randomUUID()}` });
      try {
        await migrateTwice(db);
      } finally {
        await db.close();
      }
    },
    MIGRATION_MS,
  );

  const superUrl = testEnv("TEST_PG_URL");
  it.skipIf(!superUrl)(
    "postgres",
    async () => {
      const url = await freshDatabase(superUrl ?? "");
      try {
        const db = await openDatabase({ url });
        try {
          await migrateTwice(db, { ...testConfig, databaseUrl: url });
        } finally {
          await db.close();
        }
      } finally {
        await dropDatabase(superUrl ?? "", url);
      }
    },
    MIGRATION_MS,
  );
});
