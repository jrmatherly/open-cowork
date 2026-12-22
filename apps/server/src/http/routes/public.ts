import { open } from "node:fs/promises";
import { Hono } from "hono";
import type { AppEnv, ServerDeps } from "../../deps.js";
import { PAGES_CSS, PAGES_CSS_PATH } from "../pages-css.js";

export const BRAND_LOGO_PATH = "/v1/brand/logo";
// No script, fetch, embed, framing, base URL or form: an SVG opened on its own runs nothing.
export const SVG_LOGO_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
const LOGO_MAX_BYTES = 256 * 1024;

/** The file's bytes, or null when it is unreadable, empty or over the cap. */
export async function readLogo(path: string): Promise<Buffer | null> {
  try {
    const file = await open(path, "r");
    try {
      // One byte past the cap, so an oversize file is caught without reading it all.
      const buf = Buffer.alloc(LOGO_MAX_BYTES + 1);
      const { bytesRead } = await file.read(buf, 0, buf.length, 0);
      return bytesRead === 0 || bytesRead > LOGO_MAX_BYTES
        ? null
        : buf.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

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
      .get(PAGES_CSS_PATH, (c) =>
        c.body(PAGES_CSS, 200, {
          "cache-control": "no-cache",
          "content-type": "text/css; charset=utf-8",
        }),
      )
      // The desktop loads the organization's logo from here without a session.
      .get(BRAND_LOGO_PATH, async (c) => {
        const path = deps.config.desktop?.brandLogoFile;
        const bytes = path === undefined ? null : await readLogo(path);
        if (path === undefined || bytes === null)
          return c.json({ error: "not_found" }, 404);
        const svg = path.endsWith(".svg");
        return c.body(new Uint8Array(bytes), 200, {
          "content-type": svg ? "image/svg+xml" : "image/png",
          "cache-control": "public, max-age=3600",
          "x-content-type-options": "nosniff",
          ...(svg && { "content-security-policy": SVG_LOGO_CSP }),
        });
      })
  );
}
