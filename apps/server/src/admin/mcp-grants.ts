import type { Db, Tx } from "@open-cowork/core";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireAdmin } from "../http/principal.js";
import { isUuid } from "../http/uuid.js";
import { compilePolicy, type Grant, GrantError } from "../mcp/cedar/compile.js";
import { validateCedar } from "../mcp/cedar/validate.js";
import {
  appliedCedar,
  grantableBackends,
  grantErrorText,
  grantFromRow,
  sortsBeforeAppBackend,
} from "../mcp/policy/versions.js";
import { adminWrite } from "./audit-write.js";
import { activeUserIdsByEmail, emailsOf } from "./emails.js";

type Listed = Grant & { createdBy: string };

const listed = (
  r: Parameters<typeof grantFromRow>[0] & { created_by: string },
): Listed => ({
  ...grantFromRow(r),
  createdBy: r.created_by,
});

const GrantBody = z.object({
  subjectType: z.enum(["user", "group", "all"]),
  subject: z.string().min(1).max(200).nullable(),
  backend: z.string().min(1).max(200),
  tool: z.string().min(1).max(200).nullable(),
  effect: z.enum(["permit", "forbid"]),
  actions: z
    .array(z.enum(["call", "read"]))
    .min(1)
    .max(2)
    .refine((a) => new Set(a).size === a.length, "Each action once"),
  conditions: z
    .object({
      clientKind: z.enum(["desktop", "cli", "workspace", "automation"]),
      readOnlyOnly: z.boolean(),
    })
    .partial()
    .strict()
    .default({}),
});

/** An admin names a user by email; the grant, like Cedar, keys on the user's id. */
async function bySub<G extends Omit<Grant, "id">>(trx: Tx, g: G): Promise<G> {
  if (g.subjectType !== "user" || !g.subject?.includes("@")) return g;
  const ids = await activeUserIdsByEmail(trx, g.subject);
  if (ids.length === 0) {
    throw new HttpError(400, "unknown_user", "No active user has this email");
  }
  if (ids.length > 1) {
    throw new HttpError(
      400,
      "ambiguous_user",
      "More than one active user has this email; name the user by id",
    );
  }
  return { ...g, subject: ids[0] as string };
}

/** Every row of `mcp_grants`, with who added it ("system" for P4's seeded forbids). */
export async function listGrants(db: Db): Promise<Listed[]> {
  const rows = await db.kysely
    .selectFrom("app.mcp_grants")
    .selectAll()
    .orderBy("created_at")
    .orderBy("id")
    .execute();
  return rows.map(listed);
}

/** Inserts one grant under `id` after checking it compiles and names a synced backend. Never publishes. */
export async function addGrant(
  trx: Tx,
  g: Omit<Grant, "id">,
  actorSub: string,
  id: string,
): Promise<Grant> {
  if ((g.subjectType === "all") !== (g.subject === null)) {
    throw new HttpError(
      400,
      "invalid_grant",
      'subject is null exactly when subjectType is "all"',
    );
  }
  try {
    compilePolicy([{ ...g, id: "new" }], []);
  } catch (e) {
    if (e instanceof GrantError) {
      throw new HttpError(400, "invalid_grant", e.message);
    }
    throw e;
  }
  const backend = await trx
    .selectFrom("app.mcp_backends")
    .select("id")
    .where("id", "=", g.backend)
    .executeTakeFirst();
  if (backend === undefined) {
    throw new HttpError(
      400,
      "unknown_backend",
      `The backend is not synced: ${g.backend}`,
    );
  }
  const row = await trx
    .insertInto("app.mcp_grants")
    .values({
      id,
      subject_type: g.subjectType,
      subject: g.subject,
      backend: g.backend,
      tool: g.tool,
      effect: g.effect,
      actions: g.actions,
      conditions: JSON.stringify(g.conditions),
      created_by: actorSub,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  return grantFromRow(row);
}

export async function removeGrant(trx: Tx, id: string): Promise<void> {
  const r = await trx
    .deleteFrom("app.mcp_grants")
    .where("id", "=", id)
    .executeTakeFirst();
  if (r.numDeletedRows === 0n) throw new HttpError(404, "not_found");
}

/** Lines of `next` not in `prev`, and the reverse: each Cedar policy is one line. */
function lineDiff(prev: string, next: string) {
  const a = new Set(prev.split("\n"));
  const b = new Set(next.split("\n"));
  return {
    added: [...b].filter((l) => !a.has(l)),
    removed: [...a].filter((l) => !b.has(l)),
  };
}

/** MCP grants CRUD and the draft preview. Edits change nothing live until P4's publish. */
export function mcpGrantRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const admin = requireAdmin(deps);

  app.get("/api/admin/mcp/grants", admin, async (c) => {
    const grants = await listGrants(deps.db);
    const email = await emailsOf(
      deps.db,
      grants.flatMap((g) => [g.createdBy, g.subject]),
    );
    return c.json({
      grants: grants.map((g) => ({
        ...g,
        subjectEmail: g.subjectType === "user" ? email(g.subject) : null,
        createdByEmail: email(g.createdBy),
      })),
    });
  });

  app.post("/api/admin/mcp/grants", admin, async (c) => {
    const body = await readBody(c, GrantBody);
    const actor = (c.var.principal as Principal).userId;
    const id = crypto.randomUUID();
    const grant = await adminWrite(
      deps,
      c,
      {
        action: "mcp.grant.added",
        targetType: "mcp_grant",
        targetId: id,
        after: body,
      },
      async (trx) => addGrant(trx, await bySub(trx, body), actor, id),
    );
    return c.json(grant, 201);
  });

  app.delete("/api/admin/mcp/grants/:id", admin, async (c) => {
    const id = c.req.param("id");
    if (!isUuid(id)) throw new HttpError(404, "not_found");
    const before = await deps.db.kysely
      .selectFrom("app.mcp_grants")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (before === undefined) throw new HttpError(404, "not_found");
    await adminWrite(
      deps,
      c,
      {
        action: "mcp.grant.removed",
        targetType: "mcp_grant",
        targetId: id,
        before: listed(before),
      },
      (trx) => removeGrant(trx, id),
    );
    return c.body(null, 204);
  });

  app.post("/api/admin/mcp/policy/preview", admin, async (c) => {
    const [grants, known, applied] = await Promise.all([
      listGrants(deps.db),
      grantableBackends(deps.db),
      appliedCedar(deps.db),
    ]);
    // Publish refuses these with unknown_backend, so the preview never calls them valid.
    const unsynced = grants
      .filter((g) => !known.has(g.backend))
      .map((g) => `Grant ${g.id}: backend ${g.backend} is not synced`);
    const backends = [...known];
    const appResources = deps.config.mcp?.appResources ?? [];
    const early = sortsBeforeAppBackend(backends, appResources);
    let cedar: string;
    try {
      cedar = compilePolicy(grants, backends, appResources).text;
    } catch (e) {
      if (!(e instanceof GrantError)) throw e;
      return c.json({
        cedar: "",
        valid: false,
        errors: [...unsynced, grantErrorText(e)],
        diff: { added: [], removed: [] },
        sortsBeforeAppBackend: early,
      });
    }
    const parsed = await validateCedar(cedar);
    const errors = [...unsynced, ...(parsed.ok ? [] : parsed.errors)];
    return c.json({
      cedar,
      valid: errors.length === 0,
      errors,
      diff: lineDiff(applied, cedar),
      sortsBeforeAppBackend: early,
    });
  });

  return app;
}
