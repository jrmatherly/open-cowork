import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv, ServerDeps } from "../deps.js";
import { clientIp } from "../http/client-ip.js";
import { HttpError } from "../http/errors.js";
import { type Principal, requireAdmin } from "../http/principal.js";
import { modelsOf } from "../http/routes/budgets.js";
import {
  approveReset,
  declineReset,
  listResetRequests,
} from "./usage-reset.js";

const Id = z.uuid();

/** A malformed id would be a 500 from PostgreSQL's uuid cast; an unknown id is a 404 either way. */
function idOf(id: string): string {
  if (!Id.safeParse(id).success) throw new HttpError(404, "not_found");
  return id;
}

/** The portal's Requests page: members' usage reset requests, approved or declined by an admin. */
export function requestAdminRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const admin = requireAdmin(deps);

  app.get("/api/admin/requests", admin, async (c) =>
    c.json({ requests: await listResetRequests(deps, new Date(deps.now())) }),
  );
  app.post("/api/admin/requests/:id/approve", admin, async (c) => {
    const id = idOf(c.req.param("id"));
    await approveReset(modelsOf(deps), {
      id,
      actor: c.var.principal as Principal,
      ip: clientIp(c, deps.config),
    });
    return c.body(null, 204);
  });
  app.post("/api/admin/requests/:id/decline", admin, async (c) => {
    await declineReset(deps, {
      id: idOf(c.req.param("id")),
      actor: c.var.principal as Principal,
      ip: clientIp(c, deps.config),
    });
    return c.body(null, 204);
  });
  return app;
}
