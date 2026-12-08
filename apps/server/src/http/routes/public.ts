import { Hono } from "hono";
import type { AppEnv, ServerDeps } from "../../deps.js";

/** Discovery the client reads before sign-in. */
export function publicRoutes(deps: ServerDeps): Hono<AppEnv> {
  return (
    new Hono<AppEnv>()
      // Without it the client sends every /v1 call to <publicUrl>/api/den.
      .get("/api/runtime-config", (c) =>
        c.json({ denApiUrl: deps.config.publicUrl }),
      )
      .get("/v1/features", (c) =>
        c.json({ features: { remoteDesktopDeviceLogin: true } }),
      )
  );
}
