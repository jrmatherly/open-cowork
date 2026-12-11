import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError, readBody } from "../http/errors.js";
import { requireAdmin } from "../http/principal.js";
import { type WorkspaceRow, workspaceRow } from "../workspaces/service.js";
import { adminWrite } from "./audit-write.js";

const IdleBody = z.object({ idleMinutes: z.int().min(5).max(1440) });
const RemoveBody = z.object({
  purge: z.boolean(),
  confirm: z.string().optional(),
});

/** P7's workspace admin API, for P6's Workspaces page. */
export function workspaceAdminRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const admin = requireAdmin(deps);

  function service() {
    const { workspaces: svc } = deps;
    const ws = deps.config.workspaces;
    if (svc === undefined || ws === undefined) {
      throw new HttpError(503, "workspaces_not_configured");
    }
    return { svc, ws };
  }

  async function rowFor(userId: string): Promise<WorkspaceRow> {
    const row = await workspaceRow(deps.db, userId);
    if (row === undefined) throw new HttpError(404, "not_found");
    return row;
  }

  /**
   * Runs the service call (it uses deps.db, the user lock and the cluster, so
   * never inside adminWrite), then an audit-only adminWrite that records who
   * asked; a failed call is recorded as an error row and rethrown.
   */
  async function audited<T>(
    c: Context<AppEnv>,
    action: string,
    row: WorkspaceRow,
    run: () => Promise<T>,
    after?: object,
  ): Promise<T> {
    let failed: { e: unknown } | undefined;
    let value: T | undefined;
    try {
      value = await run();
    } catch (e) {
      failed = { e };
    }
    await adminWrite(
      deps,
      c,
      { action, targetType: "workspace", targetId: row.user_id, after },
      async () => {
        if (failed !== undefined) throw failed.e;
      },
    );
    return value as T;
  }

  app.get("/api/admin/workspaces", admin, async (c) => {
    const { svc, ws } = service();
    return c.json({
      workspaces: await svc.list(),
      settings: { idleMinutes: ws.idleMinutes, maxRunning: ws.maxRunning },
    });
  });

  app.post("/api/admin/workspaces/:userId/resume", admin, async (c) => {
    const { svc } = service();
    const row = await rowFor(c.req.param("userId"));
    const state = await audited(c, "admin.workspace.resumed", row, async () => {
      const state = await svc.resume(row.user_id);
      if (state === "full") throw new HttpError(409, "full");
      return state;
    });
    return c.json({ state });
  });

  app.post("/api/admin/workspaces/:userId/suspend", admin, async (c) => {
    const { svc } = service();
    const row = await rowFor(c.req.param("userId"));
    await audited(c, "admin.workspace.suspended", row, () =>
      svc.suspend(row.user_id, "admin"),
    );
    return c.body(null, 204);
  });

  // A column the reaper reads each tick, with no cluster effect: the update runs in adminWrite's own transaction.
  app.patch("/api/admin/workspaces/:userId", admin, async (c) => {
    service();
    const { idleMinutes } = await readBody(c, IdleBody);
    const row = await rowFor(c.req.param("userId"));
    await adminWrite(
      deps,
      c,
      {
        action: "admin.workspace.idle_changed",
        targetType: "workspace",
        targetId: row.user_id,
        before: { idleMinutes: row.idle_minutes },
        after: { idleMinutes },
      },
      async (trx) => {
        const { numUpdatedRows } = await trx
          .updateTable("app.workspaces")
          .set({ idle_minutes: idleMinutes })
          .where("user_id", "=", row.user_id)
          .executeTakeFirstOrThrow();
        // A purge between rowFor and this update.
        if (numUpdatedRows === 0n) throw new HttpError(404, "not_found");
      },
    );
    return c.json({ idleMinutes });
  });

  app.delete("/api/admin/workspaces/:userId", admin, async (c) => {
    const { svc } = service();
    const { purge, confirm } = await readBody(c, RemoveBody);
    const row = await rowFor(c.req.param("userId"));
    if (purge && confirm !== row.slug) {
      throw new HttpError(400, "confirm_required");
    }
    await audited(
      c,
      "admin.workspace.removed",
      row,
      () => svc.remove(row.user_id, { purge }),
      { purge },
    );
    return c.body(null, 204);
  });

  return app;
}
