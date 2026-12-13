// Copied from AI-OS-MultiUser packages/core/src/testing/engines.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe } from "vitest";
import type { Config } from "../config/config.js";
import { type Db, openDatabase } from "../db/connect.js";
import { migrate, migrations } from "../db/migrate.js";
import { testConfig } from "./config.js";
import { runPrefix } from "./db-run.js";
import { testEnv } from "./env.js";

export type EngineCtx = { db: Db; config: Config };
type Opts = {
  before?: (db: Db) => Promise<string[]>;
  // new code: migrate's `until`, for suites that write rows a later migration would refuse.
  until?: string;
};

const CONNECT_TIMEOUT_MS = 10_000;

/** How many migrations the runner knows. A fully migrated database records this many. */
export const migrationCount = migrations.length;

// new code: lets a suite destructure `({ db, config })` when it registers, before beforeAll has opened the database.
/** A stand-in that forwards to the value `set` gives it, and throws if read before then. */
function late<T extends object>(what: string): { value: T; set(v: T): void } {
  let target: T | undefined;
  const real = (): T => {
    if (target === undefined) {
      throw new Error(
        `${what} is ready in a before hook; read it inside a test`,
      );
    }
    return target;
  };
  const value = new Proxy({} as T, {
    get: (_, k) => Reflect.get(real(), k),
    has: (_, k) => Reflect.has(real(), k),
    ownKeys: () => Reflect.ownKeys(real()),
    getOwnPropertyDescriptor: (_, k) => {
      const d = Reflect.getOwnPropertyDescriptor(real(), k);
      return d === undefined ? undefined : { ...d, configurable: true };
    },
  });
  return { value, set: (v) => (target = v) };
}

function lateCtx() {
  const db = late<Db>("ctx.db");
  const config = late<Config>("ctx.config");
  const ctx: EngineCtx = { db: db.value, config: config.value };
  return { ctx, setDb: db.set, setConfig: config.set };
}

/**
 * Registers `body` once per engine, each with a fresh, migrated database:
 * PGlite always, PostgreSQL when TEST_PG_URL (a superuser URL) is set.
 * `ctx.db` and `ctx.config` can be destructured at once and are usable from the first test.
 */
export function forEachEngine(
  name: string,
  body: (ctx: EngineCtx) => void,
  opts: Opts = {},
): void {
  describe(name, () => {
    describe("pglite", () => {
      const { ctx, setDb, setConfig } = lateCtx();
      let db: Db | undefined;
      beforeAll(async () => {
        setConfig(testConfig);
        db = await openDatabase({ pglite: `memory://${randomUUID()}` });
        setDb(db);
        await migrate(db, opts);
      });
      afterAll(() => db?.close());
      body(ctx);
    });

    const superUrl = testEnv("TEST_PG_URL");
    if (!superUrl) {
      describe.skip("postgres (TEST_PG_URL not set)", () =>
        body({} as EngineCtx));
      return;
    }
    describe("postgres", () => {
      const { ctx, setDb, setConfig } = lateCtx();
      let db: Db | undefined;
      beforeAll(async () => {
        const url = await freshDatabase(superUrl);
        setConfig({ ...testConfig, databaseUrl: url });
        db = await openDatabase({ url });
        setDb(db);
        await migrate(db, opts);
      });
      afterAll(() => db?.close());
      body(ctx);
    });
  });
}

export type PairCtx = { a: Db; b: Db; config: Config };

// new code
/**
 * PostgreSQL only, skipped without TEST_PG_URL: before each test, a fresh
 * database with two separate pools `a` and `b`, so two sessions really
 * contend (PGlite has one session, and its advisory locks are re-entrant).
 * `a` migrates it unless `migrate` is false. `config.databaseUrl` names it.
 */
export function forEachPostgresPair(
  name: string,
  body: (ctx: PairCtx) => void,
  opts: { migrate?: boolean } = {},
): void {
  const superUrl = testEnv("TEST_PG_URL");
  describe.skipIf(!superUrl)(name, () => {
    const a = late<Db>("ctx.a");
    const b = late<Db>("ctx.b");
    const config = late<Config>("ctx.config");
    let pools: Db[] = [];
    beforeEach(async () => {
      const url = await freshDatabase(superUrl as string);
      pools = await Promise.all([openDatabase({ url }), openDatabase({ url })]);
      a.set(pools[0] as Db);
      b.set(pools[1] as Db);
      config.set({ ...testConfig, databaseUrl: url });
      if (opts.migrate !== false) await migrate(a.value);
    });
    afterEach(async () => {
      await Promise.allSettled(pools.map((d) => d.close()));
    });
    body({ a: a.value, b: b.value, config: config.value });
  });
}

// new code: a bare database per suite; AI-OS's role set-up arrives with the schema that needs it.
/**
 * Creates an empty database `cowork_<run>_<random>` on the server at `superUrl`
 * and returns its URL. It is dropped when the run ends (`db-run.ts`).
 */
async function freshDatabase(superUrl: string): Promise<string> {
  const database = `${runPrefix()}${randomUUID().replaceAll("-", "")}`;
  await asSuperuser(superUrl, `create database "${database}"`);
  const url = new URL(superUrl);
  url.pathname = `/${database}`;
  return url.toString();
}

/** How many migrations the database records. */
export async function appliedCount(db: Db): Promise<number> {
  const r = await sql<{
    n: number;
  }>`select count(*)::int as n from public.cowork_migrations`.execute(
    db.kysely,
  );
  return r.rows[0]?.n ?? 0;
}

/** Runs `statement` on a connection of its own. */
async function asSuperuser(url: string, statement: string): Promise<void> {
  const client = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
}
