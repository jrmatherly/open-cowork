import { expect, test } from "vitest";
import { forEachServerEngine, request } from "../testing/kit.js";

// The gateway routes /mcp/agent and /mcp/agent/connections/tools to vMCP; a
// handler here would only ever be reached on the paths the route leaves out.
forEachServerEngine("no public MCP endpoint", ({ app }) => {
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
