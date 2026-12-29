// biome-ignore-all lint/suspicious/noTemplateCurlyInString: strings shaped like client calls, written for this test.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { pathsIn } from "../scripts/client-paths.mjs";
import { clientCalls } from "./index.js";

test("extracts org-server paths, their method and line", () => {
  const src = [
    'await requestJson(baseUrls, "/v1/me", { method: "GET", token });',
    "await requestJson(baseUrls, `/v1/apps/${encodeURIComponent(id)}/save`, {",
    '  method: "POST",',
    "});",
    'const payload = await requestJson(session, "/v1/inference-providers?scope=usable", signal);',
    "await fetchImpl(`${base.replace(/\\/+$/, \"\")}/v1/automation-runners/events`, { method: 'put' });",
    "requestJson(session, `/v1/x/${id}/oauth/start${query}`);",
    'if (path.startsWith("/v1/inference-providers/")) {}',
    'await engine.request("/api/mcp", directory);',
    'fetch("https://api.example.test/v1/models");',
    ' * a doc comment names "/v1/config-blobs/settings"',
  ].join("\n");
  expect(pathsIn("f.ts", src)).toEqual([
    ["GET", "/v1/me", "f.ts:1"],
    ["POST", "/v1/apps/:p/save", "f.ts:2"],
    ["GET", "/v1/inference-providers", "f.ts:5"],
    ["PUT", "/v1/automation-runners/events", "f.ts:6"],
    ["GET", "/v1/x/:p/oauth/start", "f.ts:7"],
  ]);
});

test("a listed helper's method or an override wins", () => {
  const file = "apps/app/src/app/lib/device-login-flow.ts";
  const src =
    'await request(destination, "/api/auth/device/code", { client_id }, d);';
  expect(pathsIn(file, src)).toEqual([
    ["POST", "/api/auth/device/code", `${file}:1`],
  ]);
  const telemetry = "apps/app/src/app/lib/den-telemetry.ts";
  expect(
    pathsIn(telemetry, 'const INGEST_PATH = "/v1/telemetry/ingest";'),
  ).toEqual([["POST", "/v1/telemetry/ingest", `${telemetry}:1`]]);
});

test("the four method fixes read as POST", () => {
  const freeAuto = "packages/free-auto/src/protocol.ts";
  expect(
    pathsIn(
      freeAuto,
      'export const MEMBER_FREE_CREDENTIAL_PATH = "/v1/inference/free/credential";',
    ),
  ).toEqual([["POST", "/v1/inference/free/credential", `${freeAuto}:1`]]);
  const fills = "packages/types/src/den/private-value-fills.ts";
  for (const path of [
    "/v1/me/private-value-fills",
    "/v1/me/private-value-events",
  ])
    expect(pathsIn(fills, `export const PATH = "${path}";`)).toEqual([
      ["POST", path, `${fills}:1`],
    ]);
  const release =
    "apps/server/src/opencode-plugins/cloud-coding-turn-release.ts";
  expect(
    pathsIn(release, 'const PATH = "/v1/cloud-coding/gateway/release";'),
  ).toEqual([["POST", "/v1/cloud-coding/gateway/release", `${release}:1`]]);
});

test("the_request_claim_path_is_listed", () => {
  const calls = clientCalls();
  expect(calls).toContain("POST /v1/remote-session-requests/:p/claim");
  expect(calls).not.toContain("POST /v1/remote-session-requests/:p");
});

test("the_computer_command_paths_are_listed", () => {
  const calls = clientCalls();
  for (const call of [
    "POST /v1/computer-commands/:p/claim",
    "POST /v1/computer-commands/:p/complete",
    "POST /v1/computer-commands/:p/file",
    "POST /v1/computer-sources/computers/:p/commands",
    "GET /v1/computer-sources/commands/:p",
  ])
    expect(calls).toContain(call);
  expect(calls).not.toContain("POST /v1/computer-commands/:p");
});

const script = fileURLToPath(
  new URL("../scripts/client-paths.mjs", import.meta.url),
);
const source = process.env.OPENWORK_GIT;

// Needs a git clone of different-ai/openwork (a bare one will do) that has the tag; drift's
// OPENWORK_SRC is a file export instead, so this one has its own variable.
test.skipIf(!source)(
  "client-paths.tsv is current",
  () => {
    const run = spawnSync(process.execPath, [script, source ?? ""], {
      encoding: "utf8",
      maxBuffer: 1 << 26,
    });
    expect(run.stdout).toBe(
      readFileSync(new URL("../client-paths.tsv", import.meta.url), "utf8"),
    );
  },
  120_000,
);
