import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv, ServerDeps } from "../deps.js";
import { clientIp } from "../http/client-ip.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireUser } from "../http/principal.js";
import {
  type ArtifactViewer,
  getArtifact,
  listArtifacts,
  retireArtifact,
  setArtifactPinned,
} from "./service.js";
import { detailOf, summaryOf } from "./view.js";

const Pin = z.object({ added: z.boolean() });

/** The desktop's saved-app routes (A9). */
export function artifactRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const user = requireUser(deps);
  const viewerOf = (c: Context<AppEnv>): ArtifactViewer => {
    const p = c.var.principal as Principal;
    return {
      userId: p.userId,
      isAdmin: p.isAdmin,
      ip: clientIp(c, deps.config),
    };
  };

  app.get("/v1/apps", user, async (c) => {
    const viewer = viewerOf(c);
    const now = deps.now();
    const rows = await listArtifacts(deps, viewer.userId);
    return c.json({
      enabled: true,
      sharingEnabled: false,
      items: rows.map((row) => summaryOf(row, viewer, now)),
    });
  });

  app.get("/v1/apps/:id", user, async (c) => {
    const viewer = viewerOf(c);
    const row = await getArtifact(deps, viewer.userId, c.req.param("id"));
    if (row === null) throw new HttpError(404, "artifact_not_found");
    return c.json(detailOf(row, viewer, deps.now()));
  });

  app.post("/v1/artifact-views/:id/retire", user, async (c) => {
    await retireArtifact(deps, viewerOf(c), c.req.param("id"));
    return c.body(null, 204);
  });

  app.post("/v1/apps/:id/dashboard", user, async (c) => {
    const viewer = viewerOf(c);
    const id = c.req.param("id");
    // A9's order is 404, 403, then 400, so a bad body first answers what the service would.
    const body = await readBody(c, Pin).catch(async (e: unknown) => {
      if ((await getArtifact(deps, viewer.userId, id)) === null) {
        throw new HttpError(404, "artifact_not_found");
      }
      if (!viewer.isAdmin) {
        throw new HttpError(
          403,
          "forbidden",
          "Only administrators can pin artifacts.",
        );
      }
      throw e;
    });
    await setArtifactPinned(deps, viewer, id, body.added);
    return c.body(null, 204);
  });

  app.post("/v1/apps/:id/save", user, () => {
    throw new HttpError(
      404,
      "feature_disabled",
      "Artifacts are saved when your agent publishes them.",
    );
  });

  app.post("/v1/apps/:id/share", user, () => {
    throw new HttpError(
      404,
      "feature_disabled",
      "Sharing artifacts isn't available on this server.",
    );
  });

  return app;
}
