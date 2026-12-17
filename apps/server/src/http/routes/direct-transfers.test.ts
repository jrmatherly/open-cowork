import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { testConfig } from "@open-cowork/core/testing";
import { expect, test } from "vitest";
import { forEachServerEngine, request } from "../../testing/kit.js";
import {
  DIRECT_TRANSFER_PATHS,
  directTransferRoutes,
} from "./direct-transfers.js";

const GOOGLE =
  "Direct Drive and Gmail transfers are not available in this organization. Use the organization's google-drive tools instead (download_file_content to read a file, create_file to create one) and the google-gmail create_draft tool for drafts. Large files cannot be moved into or out of the workspace here. Nothing was uploaded, created or changed, so this needs no retry.";
const MICROSOFT =
  "Direct Microsoft 365 transfers are not available in this organization. Use the organization's MCP tools for Microsoft 365 if an administrator has connected them. Nothing was uploaded, created or changed, so this needs no retry.";
const SLACK =
  "Direct Slack uploads are not available in this organization. Use the organization's MCP tools for Slack if an administrator has connected them. Nothing was uploaded, created or changed, so this needs no retry.";

function copyFor(path: string): string {
  if (path.includes("/google-workspace/")) return GOOGLE;
  if (path.includes("/microsoft-365/")) return MICROSOFT;
  return SLACK;
}

const SESSIONS = "/v1/direct-uploads/microsoft-365/drive-upload-sessions";

forEachServerEngine("direct transfers", (ctx) => {
  test("every_direct_path_refuses_with_409", async () => {
    expect(DIRECT_TRANSFER_PATHS).toHaveLength(9);
    for (const entry of DIRECT_TRANSFER_PATHS) {
      const [method = "", path = ""] = entry.split(" ");
      const r = await request(ctx.app, method, path.replaceAll(":id", "x"));
      expect({ entry, status: r.status, body: await r.json() }).toEqual({
        entry,
        status: 409,
        body: { error: "direct_transfer_unsupported", message: copyFor(path) },
      });
    }
  });

  test("google_downloads_need_a_bearer", async () => {
    const file = "/v1/direct-downloads/google-workspace/drive-files/x";
    for (const path of [file, `${file}/content`]) {
      const r = await request(ctx.app, "GET", path);
      expect(r.status).toBe(401);
      expect(await r.json()).toMatchObject({ error: "invalid_token" });
    }
  });

  test("google_upload_sessions_need_a_bearer", async () => {
    const r = await request(
      ctx.app,
      "POST",
      "/v1/direct-uploads/google-workspace/drive-upload-sessions",
      { body: {} },
    );
    expect(r.status).toBe(401);
    expect(await r.json()).toMatchObject({ error: "invalid_token" });
  });

  test("large_upload_session_is_409_not_404", async () => {
    const r = await request(ctx.app, "POST", SESSIONS, { body: {} });
    expect(r.status).toBe(409);
  });

  test("refusal_needs_no_desktop_session", async () => {
    const mcp = await request(ctx.app, "POST", SESSIONS, {
      bearer: `ocw_m_${"a".repeat(43)}`,
    });
    const none = await request(ctx.app, "POST", SESSIONS);
    expect([mcp.status, none.status]).toEqual([409, 409]);
  });

  test("refusal_reads_the_upload_through_the_app_middleware", async () => {
    const req = new Request(
      new URL("/v1/direct-uploads/slack/files", testConfig.publicUrl),
      {
        method: "POST",
        // As a client sends it: with no length, bodyLimit reads the body itself and hides a missing drain.
        headers: { "content-length": String(1024 * 1024) },
        body: new Uint8Array(1024 * 1024),
      },
    );
    const r = await ctx.app.request(req);
    expect(r.status).toBe(409);
    expect(req.bodyUsed).toBe(true);
  });

  test("unknown_direct_path_stays_404", async () => {
    const r = await request(
      ctx.app,
      "POST",
      "/v1/direct-uploads/dropbox/files",
    );
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: "not_found" });
  });
});

test("refusal_drains_the_upload_body", async () => {
  const server = serve({
    fetch: directTransferRoutes().fetch,
    port: 0,
    hostname: "127.0.0.1",
  });
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  try {
    const file = new Blob([new Uint8Array(1024 * 1024)]);
    for (let i = 0; i < 50; i++) {
      const form = new FormData();
      form.append("file", file, "a.bin");
      const r = await fetch(
        `http://127.0.0.1:${port}/v1/direct-uploads/slack/files`,
        { method: "POST", body: form },
      );
      expect(r.status).toBe(409);
      expect(await r.json()).toEqual({
        error: "direct_transfer_unsupported",
        message: SLACK,
      });
    }
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// Node's fetch does not reset on an unread body the way Bun's does, so the read is pinned directly.
test("refusal_reads_the_whole_upload_first", async () => {
  const req = new Request("http://x/v1/direct-uploads/slack/files", {
    method: "POST",
    body: new Uint8Array(1024 * 1024),
  });
  const r = await directTransferRoutes().fetch(req);
  expect(r.status).toBe(409);
  expect(req.bodyUsed).toBe(true);
});

// The desktop relabels a failed tool by these (MIT client v0.18.79 error-attribution.ts:314,328-332 and
// code-mode-summary.ts:81); quotes and newlines would break the JSON text the newer engine embeds it in.
const MISFILED = [
  /timeout|timed out|deadline|\b504\b/i,
  /\b401\b|unauthori[sz]ed|invalid[_ ]token|authentication required/i,
  /\b403\b|forbidden|access[_ ]denied|insufficient[_ ]scope/i,
  /\bECONNRESET\b|socket connection was closed unexpectedly|\bsocket hang up\b/i,
  /\b50[0234]\b|internal[_ ]server[_ ]error|bad gateway|service unavailable|fetch failed|ENOTFOUND/i,
  /["\n]/,
];

test("refusal_copy_is_safe_for_the_desktop", () => {
  const bad = [
    "timed out",
    "invalid token",
    "insufficient scope",
    "socket hang up",
    "bad gateway",
    '"',
  ];
  expect(bad.map((b) => MISFILED.some((re) => re.test(b)))).toEqual(
    bad.map(() => true),
  );
  for (const message of [GOOGLE, MICROSOFT, SLACK]) {
    expect(MISFILED.filter((re) => re.test(message))).toEqual([]);
  }
});
