import { Hono } from "hono";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { type Principal, requireAdmin } from "../http/principal.js";
import { isUuid } from "../http/uuid.js";
import {
  listUpstreamConnections,
  revokeUpstreamConnection,
} from "../upstream/admin.js";
import { isProviderId } from "../upstream/providers.js";
import { storeDepsOf } from "../upstream/store.js";

/** `/api/admin/upstream-connections`: P4's list and revoke; P4 audits the revoke itself. */
export function upstreamConnectionRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const admin = requireAdmin(deps);

  app.get("/api/admin/upstream-connections", admin, async (c) => {
    const userId = c.req.query("userId") || undefined;
    const provider = c.req.query("provider") || undefined;
    if (provider !== undefined && !isProviderId(provider))
      throw new HttpError(400, "invalid_request", "Unknown provider");
    return c.json({
      connections: await listUpstreamConnections(deps.db, {
        userId,
        provider,
      }),
    });
  });

  app.delete("/api/admin/upstream-connections/:id", admin, async (c) => {
    const id = c.req.param("id");
    if (!isUuid(id)) throw new HttpError(404, "not_found");
    await revokeUpstreamConnection(
      storeDepsOf(deps),
      id,
      (c.var.principal as Principal).userId,
    );
    return c.body(null, 204);
  });

  return app;
}
