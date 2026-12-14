import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, test } from "vitest";
import { columnTypes, forEachEngine, insert } from "../testing/index.js";
import { migrate } from "./migrate.js";

const llmKey = (u: string, extra: Record<string, unknown> = {}) => ({
  user_id: u,
  prefix: "ocw_k_AbCd",
  sha256: randomBytes(32),
  ciphertext: randomBytes(48),
  nonce: randomBytes(12),
  key_id: "k1",
  ...extra,
});

forEachEngine("schema 0015 audit cleanup", ({ db }) => {
  test("0015 drops disabled keys, the unused automation columns, and indexes usage_events ts", async () => {
    const u = `sub-${randomUUID()}`;
    await insert(db, "app.users", { id: u, email: `${u}@cowork.test` });
    // A user with no other key, so llm_keys_one_live cannot reject it first.
    await expect(
      insert(db, "app.llm_keys", llmKey(u, { status: "disabled" })),
    ).rejects.toThrow(/llm_keys_status_check/);

    const cols = await columnTypes(db, "app", "automations");
    for (const c of ["mcp_scope", "last_run_at", "last_status"]) {
      expect(cols).not.toHaveProperty(c);
    }

    const idx = await sql<{ indexdef: string }>`
      select indexdef from pg_indexes
      where schemaname = 'app' and tablename = 'usage_events'
        and indexname = 'usage_events_ts'`.execute(db.kysely);
    expect(idx.rows[0]?.indexdef).toMatch(/\(ts\)/);
  });
});

forEachEngine(
  "schema 0015 over existing data",
  ({ db }) => {
    test("0015 applies over a disabled key and filled automation columns", async () => {
      const u = `sub-${randomUUID()}`;
      const org = `org-${randomUUID()}`;
      await insert(db, "app.users", { id: u, email: `${u}@cowork.test` });
      await insert(db, "app.orgs", { id: org, slug: org, name: "Org" });
      await insert(db, "app.llm_keys", llmKey(u, { status: "disabled" }));
      await insert(db, "app.automations", {
        user_id: u,
        org_id: org,
        name: "daily",
        cron: "0 7 * * *",
        prompt: "Summarise my day",
        model: "claude-sonnet-5-5",
        cronjob_name: `auto-${randomUUID()}`,
        mcp_scope: ["github"],
        last_run_at: new Date(),
        last_status: "ok",
      });

      await migrate(db);

      const key = await sql<{ status: string; revoked: boolean }>`
        select status, revoked_at is not null as revoked
        from app.llm_keys where user_id = ${u}`.execute(db.kysely);
      expect(key.rows).toEqual([{ status: "revoked", revoked: true }]);
      const autos = await sql<{ name: string }>`
        select name from app.automations where user_id = ${u}`.execute(
        db.kysely,
      );
      expect(autos.rows).toEqual([{ name: "daily" }]);
    });
  },
  { until: "0014_workspace_sessions" },
);
