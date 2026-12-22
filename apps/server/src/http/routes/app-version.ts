import { Hono } from "hono";
import type { AppEnv } from "../../deps.js";

/** The OpenWork desktop release the contract drift test runs against; scripts/install-macos.sh pins the same. */
export const TESTED_DESKTOP_VERSION = "0.18.82";

/** The desktop's update check. minAppVersion "0.0.0" is the client's "no floor"; an empty one drops every release. */
export function appVersionRoutes(): Hono<AppEnv> {
  return new Hono<AppEnv>().get("/v1/app-version", (c) =>
    c.json({
      minAppVersion: "0.0.0",
      latestAppVersion: TESTED_DESKTOP_VERSION,
      publishedDesktopVersions: [TESTED_DESKTOP_VERSION],
    }),
  );
}
