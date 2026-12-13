import { listAudit, verifyAuditChain } from "@open-cowork/core";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { requireAdmin } from "../http/principal.js";
import { emailsOf } from "./emails.js";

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
/** A string field of a stored before/after blob, or null. */
const strAt = (blob: unknown, key: string) => {
  const v = (blob as Record<string, unknown> | null)?.[key];
  return typeof v === "string" ? v : null;
};

type GrantRef = {
  subjectType: string | null;
  subject: string | null;
  backend: string;
  tool: string | null;
};

/** The grant an mcp_grant row names: `after` for mcp.grant.added (the request body), else `before` (mcp.grant.removed). */
function grantOf(r: {
  targetType: string | null;
  after: unknown;
  before: unknown;
}): GrantRef | null {
  if (r.targetType !== "mcp_grant") return null;
  for (const side of [r.after, r.before]) {
    const backend = strAt(side, "backend");
    if (backend !== null) {
      return {
        subjectType: strAt(side, "subjectType"),
        subject: strAt(side, "subject"),
        backend,
        tool: strAt(side, "tool"),
      };
    }
  }
  return null;
}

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
    const grants = rows.map(grantOf);
    const ids = new Set<string>();
    rows.forEach((r, i) => {
      if (r.actorSub !== null) ids.add(r.actorSub);
      // A workspace is keyed by its owner's user id.
      if (
        (r.targetType === "user" || r.targetType === "workspace") &&
        r.targetId !== null
      ) {
        ids.add(r.targetId);
      }
      const g = grants[i];
      if (g?.subjectType === "user" && g.subject !== null) ids.add(g.subject);
    });
    const email = await emailsOf(deps.db, ids);
    // A user subject is an email as typed (added) or an id (removed); an email matches no id.
    const whoOf = (g: GrantRef) => {
      switch (g.subjectType) {
        case "all":
          return "everyone";
        case "group":
          return g.subject === null ? null : `group ${g.subject}`;
        case "user":
          return g.subject === null ? null : (email(g.subject) ?? g.subject);
        default:
          return null;
      }
    };
    // Worded as the MCP Grants page words a grant.
    const labelOf = (g: GrantRef | null) => {
      const who = g === null ? null : whoOf(g);
      if (g === null || who === null) return null;
      return `${who} on ${g.backend}${g.tool === null ? " (all tools)" : ` / ${g.tool}`}`;
    };
    const last = rows.at(-1);
    return c.json({
      // Named field by field, so the hashes, before/after (amounts, keys) and any new column stay on the server.
      rows: rows.map((r, i) => ({
        seq: r.seq,
        ts: r.ts,
        actorSub: r.actorSub,
        actorEmail: email(r.actorSub),
        actorKind: r.actorKind,
        action: r.action,
        targetType: r.targetType,
        targetId: r.targetId,
        // adminWrite records a created user's email, before it has an id, in `after`.
        targetEmail:
          r.targetType !== "user"
            ? null
            : r.targetId !== null
              ? email(r.targetId)
              : strAt(r.after, "email"),
        targetLabel:
          r.targetType === "workspace" && r.targetId !== null
            ? (email(r.targetId) ?? r.targetId)
            : labelOf(grants[i] ?? null),
        ip: r.ip,
        result: r.result,
        // adminWrite records a failure's code in `after`.
        error: strAt(r.after, "error"),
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
