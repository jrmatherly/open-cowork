// Copied from AI-OS-MultiUser apps/server/src/http/routes/health.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { latestMigration, sql } from "@open-cowork/core";
import { Hono } from "hono";
import type { AppEnv, ServerDeps } from "../../deps.js";

export function healthRoutes(deps: ServerDeps) {
  const ok = () => Response.json({ ok: true });
  return (
    new Hono<AppEnv>()
      .get("/healthz", ok)
      .get("/startupz", ok)
      // Ready once the database records the last migration this code holds, so
      // a schema behind the code answers 503.
      .get("/readyz", async (c) => {
        // new code: one role, so the query runs on the Db's own handle.
        const migrated =
          await sql`select 1 from public.cowork_migrations where name = ${latestMigration}`
            .execute(deps.db.kysely)
            .then(
              (r) => r.rows.length === 1,
              () => false,
            );
        if (migrated) return c.json({ ok: true });
        return c.json({ error: "not_ready" }, 503);
      })
  );
}
