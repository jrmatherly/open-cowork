import { expect, test } from "vitest";
import { forEachServerEngine, request } from "../testing/kit.js";

// The gateway routes these to vMCP, so a handler here would never be reached.
// Only a vetted service's own address is ours (page-connection.ts).
forEachServerEngine("vMCP's public paths are not ours", ({ app }) => {
  test.each([
    ["POST", "/mcp/agent"],
    ["GET", "/mcp/agent/"],
    ["POST", "/mcp/agent/connections/tools"],
  ])("mcp_paths_are_not_served_by_open_cowork: %s %s", async (method, path) => {
    const res = await request(app, method, path, {
      ...(method === "POST" && {
        body: { jsonrpc: "2.0", id: 1, method: "initialize" },
      }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });
});
