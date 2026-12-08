import { expect, test } from "vitest";
import {
  appliedCount,
  dropDatabase,
  forEachEngine,
  freshDatabase,
  migrationCount,
  testEnv,
} from "../testing/index.js";
import { type Db, openDatabase } from "./connect.js";
import { latestMigration, migrate } from "./migrate.js";
import { sql, withTx } from "./tx.js";

forEachEngine("migrate", ({ db }) => {
  test("records every migration once", async () => {
    await migrate(db);
    const rows = await withTx(db, (t) =>
      sql<{
        name: string;
      }>`select name from public.cowork_migrations order by name`.execute(t),
    );
    expect(rows.rows.map((r) => r.name)).toEqual(
      [...new Set(rows.rows.map((r) => r.name))].sort(),
    );
    expect(rows.rows.length).toBe(migrationCount);
    // F4: the list is empty until Tasks 4 and 5, so there is no last row to name yet.
    if (migrationCount > 0) {
      expect(rows.rows.at(-1)?.name).toBe(latestMigration);
    } else {
      expect(latestMigration).toBe("0000_none");
    }
  });

  test("migrate is idempotent", async () => {
    await migrate(db);
    await migrate(db);
    expect(await appliedCount(db)).toBe(migrationCount);
  });
});

// Concurrency is PostgreSQL-only. PGlite has one shared connection and advisory locks are re-entrant
// within a session, so a PGlite "concurrent" run proves nothing about the lock. This test opens two
// separate pools so two sessions really contend.
const superUrl = testEnv("TEST_PG_URL");
test.skipIf(!superUrl)(
  "migrate is safe to run concurrently (two pools)",
  async () => {
    const url = await freshDatabase(superUrl ?? "");
    const a = await openDatabase({ url });
    const b = await openDatabase({ url });
    // Like Better Auth's schema diff: read what exists, then return DDL. Without the lock both
    // runs see no table and the second `create table` fails; the sleep widens that window.
    const before = async (db: Db) => {
      const found = await sql<{
        t: string | null;
      }>`select to_regclass('public.race_probe')::text as t`.execute(db.kysely);
      const exists = found.rows[0]?.t != null;
      return exists
        ? []
        : ["select pg_sleep(0.3)", "create table public.race_probe (id int)"];
    };
    try {
      await Promise.all([migrate(a, { before }), migrate(b, { before })]);
      expect(await appliedCount(a)).toBe(migrationCount);
    } finally {
      await a.close();
      await b.close();
      await dropDatabase(superUrl ?? "", url);
    }
  },
);

const order: string[] = [];
forEachEngine(
  "migrate (cont.)",
  ({ db }) => {
    test("before() statements run first, inside the lock", async () => {
      // forEachEngine's beforeAll ran migrate with the `before` below.
      expect(order).toContain("before");
      const probe = await withTx(db, (t) =>
        sql<{
          held: number;
          applied: number;
        }>`select held::int, applied::int from public.before_probe`.execute(t),
      );
      // The statement ran on the session holding the migration lock, before any migration was recorded.
      expect(probe.rows).toEqual([{ held: 1, applied: 0 }]);
    });
  },
  {
    before: async () => {
      order.push("before");
      return [
        `create table public.before_probe as select
           (select count(*) from pg_locks
              where locktype = 'advisory' and objid = 7301001 and granted
                and pid = pg_backend_pid()) as held,
           (select count(*) from public.cowork_migrations) as applied`,
      ];
    },
  },
);
