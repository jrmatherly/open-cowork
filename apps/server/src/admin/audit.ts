import { listAudit, verifyAuditChain } from "@open-cowork/core";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { requireAdmin } from "../http/principal.js";

const MAX = 200;
const positive = (digits: number) =>
  z
    .string()
    .regex(new RegExp(`^[1-9][0-9]{0,${digits - 1}}$`))
    .transform(Number);
// Postgres rejects a NUL in text, which would surface as a 500.
const filter = z
  .string()
  .max(200)
  .refine((v) => !v.includes("\0"));
const QUERY = z.object({
  action: filter.optional(),
  actor: filter.optional(),
  // 15 digits keeps a seq a safe integer.
  before: positive(15).optional(),
  limit: positive(9).optional(),
});

/** The audit log, read-only: pages newest first, and the hash chain's verdict. */
export function auditRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const admin = requireAdmin(deps);

  app.get("/api/admin/audit", admin, async (c) => {
    // A blank filter is no filter, as a form with empty fields sends it.
    const raw = Object.fromEntries(
      Object.entries(c.req.query()).filter(([, v]) => v !== ""),
    );
    const q = QUERY.safeParse(raw);
    if (!q.success) {
      throw new HttpError(400, "invalid_request", "The query is not valid");
    }
    const limit = Math.min(MAX, q.data.limit ?? 50);
    const rows = await listAudit(deps.db, {
      limit,
      beforeSeq: q.data.before,
      action: q.data.action,
      actorSub: q.data.actor,
    });
    const ids = new Set<string>();
    for (const r of rows) {
      if (r.actorSub !== null) ids.add(r.actorSub);
      if (r.targetType === "user" && r.targetId !== null) ids.add(r.targetId);
    }
    const emails = new Map(
      ids.size === 0
        ? []
        : (
            await deps.db.kysely
              .selectFrom("app.users")
              .select(["id", "email"])
              .where("id", "in", [...ids])
              .execute()
          ).map((u) => [u.id, u.email]),
    );
    const email = (id: string | null) =>
      id === null ? null : (emails.get(id) ?? null);
    // adminWrite records a failure's code, and a created user's email before it has an id, in `after`.
    const fromAfter = (after: unknown, key: string) => {
      const v = (after as Record<string, unknown> | null)?.[key];
      return typeof v === "string" ? v : null;
    };
    const last = rows.at(-1);
    return c.json({
      // Named field by field, so the hashes, before/after (amounts, keys) and any new column stay on the server.
      rows: rows.map((r) => ({
        seq: r.seq,
        ts: r.ts,
        actorSub: r.actorSub,
        actorEmail: email(r.actorSub),
        actorKind: r.actorKind,
        action: r.action,
        targetType: r.targetType,
        targetId: r.targetId,
        targetEmail:
          r.targetType !== "user"
            ? null
            : r.targetId !== null
              ? email(r.targetId)
              : fromAfter(r.after, "email"),
        ip: r.ip,
        result: r.result,
        error: fromAfter(r.after, "error"),
      })),
      next: rows.length === limit && last !== undefined ? last.seq : null,
    });
  });

  app.get("/api/admin/audit/verify", admin, async (c) => {
    const v = await verifyAuditChain(deps.db);
    return c.json({ ok: v.ok, brokenAt: v.ok ? null : v.seq });
  });

  return app;
}
