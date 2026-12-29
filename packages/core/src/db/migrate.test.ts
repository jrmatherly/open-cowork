import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import {
  appliedCount,
  forEachEngine,
  forEachPostgresPair,
  insert,
  migrationCount,
} from "../testing/index.js";
import type { Db } from "./connect.js";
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
    expect(migrationCount).toBeGreaterThan(0);
    expect(rows.rows.at(-1)?.name).toBe(latestMigration);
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
forEachPostgresPair(
  "migrate on two pools",
  ({ a, b }) => {
    test("migrate is safe to run concurrently (two pools)", async () => {
      // Like Better Auth's schema diff: read what exists, then return DDL. Without the lock both
      // runs see no table and the second `create table` fails; the sleep widens that window.
      const before = async (db: Db) => {
        const found = await sql<{
          t: string | null;
        }>`select to_regclass('public.race_probe')::text as t`.execute(
          db.kysely,
        );
        const exists = found.rows[0]?.t != null;
        return exists
          ? []
          : ["select pg_sleep(0.3)", "create table public.race_probe (id int)"];
      };
      await Promise.all([migrate(a, { before }), migrate(b, { before })]);
      expect(await appliedCount(a)).toBe(migrationCount);
    }, 20_000); // Two full migration runs plus the probe's sleep; past Vitest's 5 s default on a loaded host.
  },
  { migrate: false },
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

forEachEngine("schema 0019 agent spend", ({ db }) => {
  test("migration_0019_adds_agent_spend", async () => {
    expect(latestMigration).toBe("0038_computer_machine_key");
    const u = randomUUID();
    await insert(db, "app.users", { id: u, email: `${u}@x.test`, name: u });
    const o = `org-${randomUUID()}`;
    await insert(db, "app.orgs", { id: o, slug: o, name: "Org" });
    const agent = randomUUID();
    await insert(db, "app.personal_agents", {
      id: agent,
      user_id: u,
      org_id: o,
      name: "A",
      brief: "b",
    });
    await insert(db, "app.usage_events", {
      ts: new Date(),
      user_id: u,
      model: "m",
      provider: "p",
      agent_id: agent,
    });
    const used = await withTx(db, (t) =>
      sql<{
        n: number;
      }>`select count(*)::int as n from app.usage_events where agent_id = ${agent}`.execute(
        t,
      ),
    );
    expect(used.rows[0]?.n).toBe(1);

    const names = await withTx(db, (t) =>
      sql<{
        conname: string;
      }>`select conname from pg_constraint where conrelid = 'app.automations'::regclass and contype = 'c'`.execute(
        t,
      ),
    );
    expect(names.rows.map((r) => r.conname)).toContain(
      "automations_status_check",
    );
    const automation = (status: string) => ({
      user_id: u,
      org_id: o,
      name: `a-${randomUUID().slice(0, 8)}`,
      cron: "0 7 * * *",
      prompt: "p",
      model: "m",
      cronjob_name: `auto-${randomUUID()}`,
      status,
    });
    await insert(db, "app.automations", automation("suspended_over_budget"));
    await expect(
      insert(db, "app.automations", automation("bogus")),
    ).rejects.toThrow(/automations_status_check/);
  });
});
