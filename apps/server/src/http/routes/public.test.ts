import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "@open-cowork/core";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ADMIN, PUBLIC } from "../../testing/identity.js";
import { forEachServerEngine, request } from "../../testing/kit.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';

function logoFile(name: string, bytes: Buffer | string): string {
  const path = join(mkdtempSync(join(tmpdir(), "cowork-logo-")), name);
  writeFileSync(path, bytes);
  return path;
}

forEachServerEngine("v1 brand logo", ({ deps, app }) => {
  // The engine's config is a read-only stand-in, so each test swaps in a copy.
  let original: Config;
  beforeEach(() => {
    original = deps.config;
  });
  afterEach(() => {
    deps.config = original;
  });
  const setLogo = (brandLogoFile: string) => {
    deps.config = { ...original, desktop: { brandLogoFile } };
  };

  const get = (host = PUBLIC) =>
    request(app, "GET", "/v1/brand/logo", { host });

  test("serves the logo file with its type", async () => {
    setLogo(logoFile("logo.png", PNG));
    const r = await get();
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/png");
    expect(r.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await r.arrayBuffer())).toEqual(PNG);
  });

  test("an svg logo cannot run script", async () => {
    setLogo(logoFile("logo.svg", SVG));
    const r = await get();
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/svg+xml");
    expect(r.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await r.text()).toBe(SVG);
  });

  test("404 when no logo is configured", async () => {
    const r = await get();
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: "not_found" });
  });

  test("404 when the logo is unreadable or over 256 KiB", async () => {
    for (const brandLogoFile of [
      "/nonexistent/cowork-logo.png",
      logoFile("big.png", Buffer.alloc(256 * 1024 + 1)),
    ]) {
      setLogo(brandLogoFile);
      const r = await get();
      expect(r.status, brandLogoFile).toBe(404);
      expect(await r.json()).toEqual({ error: "not_found" });
    }
    setLogo(logoFile("max.png", Buffer.alloc(256 * 1024)));
    expect((await get()).status).toBe(200);
  });

  test("it is not served on the admin host", async () => {
    setLogo(logoFile("logo.png", PNG));
    expect((await get(ADMIN)).status).toBe(404);
  });
});
