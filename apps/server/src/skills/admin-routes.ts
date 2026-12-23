import { Hono, type MiddlewareHandler } from "hono";
import { adminWrite } from "../admin/audit-write.js";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { type Principal, requireAdmin } from "../http/principal.js";
import { isUuid } from "../http/uuid.js";
import { memberSkillsOn } from "./current.js";
import {
  listShareRequests,
  shareRequest,
  shareRequestDetail,
} from "./share.js";

const API = "/api/admin/skill-requests";

const unknown = () => new HttpError(404, "not_found");
const idOf = (id: string): string => {
  if (!isUuid(id)) throw unknown();
  return id;
};
/** Why a request cannot be reviewed: it is gone, or someone decided it. */
const refusal = (row: object | undefined) =>
  row === undefined
    ? unknown()
    : new HttpError(
        409,
        "request_not_pending",
        "This request is no longer waiting.",
      );

/** The portal's Skills requests: an admin reads and approves or declines the exact text asked for (D86). */
export function skillRequestAdminRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const admin = requireAdmin(deps);
  const on: MiddlewareHandler<AppEnv> = async (c, next) =>
    memberSkillsOn(deps) ? next() : c.notFound();

  app.get(API, admin, async (c) => {
    const enabled = memberSkillsOn(deps);
    return c.json({
      enabled,
      requests: enabled ? await listShareRequests(deps) : [],
    });
  });

  app.get(`${API}/:id`, on, admin, async (c) => {
    const detail = await shareRequestDetail(deps, idOf(c.req.param("id")));
    if (detail === undefined) throw unknown();
    return c.json(detail);
  });

  for (const [action, status] of [
    ["approve", "approved"],
    ["decline", "denied"],
  ] as const)
    app.post(`${API}/:id/${action}`, on, admin, async (c) => {
      const id = idOf(c.req.param("id"));
      const row = await shareRequest(deps, deps.db.kysely, id);
      if (row?.status !== "pending") throw refusal(row);
      await adminWrite(
        deps,
        c,
        {
          action: `member_skill.${action}`,
          targetType: "member_skill",
          targetId: row.skill_id,
          after: {
            requestId: id,
            userId: row.owner_id,
            versionId: row.version_id,
            size: row.size,
            sha256: row.sha256,
          },
        },
        async (trx) => {
          const done = await trx
            .updateTable("app.skill_share_requests")
            .set({
              status,
              reviewed_by: (c.var.principal as Principal).userId,
              reviewed_at: new Date(deps.now()),
            })
            .where("id", "=", id)
            .where("status", "=", "pending")
            .returning("id")
            .executeTakeFirst();
          if (done === undefined)
            throw refusal(await shareRequest(deps, trx, id));
        },
      );
      return c.body(null, 204);
    });

  return app;
}
