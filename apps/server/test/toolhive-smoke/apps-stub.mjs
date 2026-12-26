// MCP Apps backend. One app tool always listed, one listed only when the
// client advertised the io.modelcontextprotocol/ui extension (the SEP-1865 SHOULD), and a ui://
// resource whose content item carries _meta.ui (CSP, border), which the desktop reads.
// It also lists a second page, which the policy never vets. STUB_NAME tells two instances apart in the page text.

import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

const EXT = "io.modelcontextprotocol/ui";
const URI = "ui://apps-stub/view.html";
const OTHER_URI = "ui://apps-stub/other.html";
const NAME = process.env.STUB_NAME ?? "apps-stub";
const sessions = new Map();
let lastInitCaps = null;

function rpc(body, sid) {
  if (body?.jsonrpc !== "2.0" || typeof body.method !== "string")
    return {
      status: 400,
      body: {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" },
      },
    };
  if (!("id" in body)) return { status: 202, body: null };
  const ok = (result, headers = {}) => ({
    status: 200,
    headers,
    body: { jsonrpc: "2.0", id: body.id, result },
  });
  const params = body.params ?? {};
  switch (body.method) {
    case "initialize": {
      const id = randomUUID();
      lastInitCaps = params.capabilities ?? null;
      sessions.set(id, lastInitCaps);
      console.log(`initialize caps=${JSON.stringify(lastInitCaps)}`);
      return ok(
        {
          protocolVersion: params.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {}, resources: {}, extensions: { [EXT]: {} } },
          serverInfo: { name: NAME, version: "1" },
        },
        { "mcp-session-id": id },
      );
    }
    case "ping":
      return ok({});
    case "tools/list": {
      const caps = sessions.get(sid) ?? null;
      const app = (name, page = URI) => ({
        name,
        description: `MCP App ${name}.`,
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true },
        _meta: {
          ui: { resourceUri: page, visibility: ["model", "app"] },
          "ui/resourceUri": page,
        },
      });
      return ok({
        tools: [
          app("view_always"),
          app("view_other", OTHER_URI),
          ...(caps?.extensions?.[EXT] ? [app("view_gated")] : []),
          {
            name: "caps_seen",
            description: "Returns the capabilities vMCP sent at initialize.",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true },
          },
        ],
      });
    }
    case "tools/call":
      return ok({
        content: [{ type: "text", text: JSON.stringify({ lastInitCaps }) }],
      });
    case "resources/list":
      return ok({
        resources: [URI, OTHER_URI].map((uri) => ({
          uri,
          name: uri,
          mimeType: "text/html;profile=mcp-app",
        })),
      });
    case "resources/templates/list":
      return ok({ resourceTemplates: [] });
    case "resources/read":
      return ok({
        contents: [
          {
            uri: params.uri,
            mimeType: "text/html;profile=mcp-app",
            text: `<!doctype html><p>${NAME}</p>`,
            _meta: {
              ui: {
                csp: { connectDomains: ["https://api.example.com"] },
                prefersBorder: false,
              },
            },
          },
        ],
      });
    default:
      return {
        status: 200,
        body: {
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32601, message: "Method not found" },
        },
      };
  }
}

createServer((req, res) => {
  if (req.url !== "/mcp") {
    res.writeHead(404);
    return res.end();
  }
  if (req.method === "DELETE") {
    sessions.delete(req.headers["mcp-session-id"]);
    res.writeHead(200);
    return res.end();
  }
  if (req.method !== "POST") {
    res.writeHead(405);
    return res.end();
  }
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    let body;
    try {
      body = JSON.parse(raw);
    } catch {}
    const reply = rpc(body, req.headers["mcp-session-id"]);
    res.writeHead(reply.status, {
      ...(reply.body === null ? {} : { "content-type": "application/json" }),
      ...(reply.headers ?? {}),
    });
    res.end(reply.body === null ? "" : JSON.stringify(reply.body));
  });
}).listen(8082);
