import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { ADMIN, PUBLIC, WS } from "../../testing/identity.js";
import { forEachServerEngine, request } from "../../testing/kit.js";
import { TESTED_DESKTOP_VERSION } from "./app-version.js";

forEachServerEngine("v1 app-version", ({ app }) => {
  test("the desktop version advert is public and names the tested version", async () => {
    const r = await request(app, "GET", "/v1/app-version", { host: PUBLIC });
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(await r.json()).toEqual({
      minAppVersion: "0.0.0",
      latestAppVersion: TESTED_DESKTOP_VERSION,
      publishedDesktopVersions: [TESTED_DESKTOP_VERSION],
    });
  });

  test.each([
    ["the admin host", ADMIN],
    ["a workspace host", WS],
  ])("it is not served on %s", async (_, host) => {
    const r = await request(app, "GET", "/v1/app-version", { host });
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: "not_found" });
  });
});

test("the installer pins the same version", () => {
  const sh = readFileSync(
    new URL("../../../../../scripts/install-macos.sh", import.meta.url),
    "utf8",
  );
  expect(sh).toMatch(
    new RegExp(
      `^OPENWORK_VERSION=${TESTED_DESKTOP_VERSION.replaceAll(".", "\\.")}$`,
      "m",
    ),
  );
  expect(sh).not.toContain("/latest/download/latest-mac.yml");
});
