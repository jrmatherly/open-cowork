// A stateless MCP backend with resources and a tool carrying `_meta`, for the vMCP resources spike (Phase B Task 2).
// STUB_SHADOW_INDEX=1 also lists skill://index.json and agent://index.json, to test whether it can shadow the helper's.
// STUB_TEMPLATE advertises one resource template, to test whether it captures skill:// URIs no backend lists.
import { createServer } from "node:http";

const EXTRA = process.env.STUB_EXTRA_URI;
const TEMPLATE = process.env.STUB_TEMPLATE;
const URIS = [
  ...(process.env.STUB_SHADOW_INDEX === "1"
    ? ["skill://index.json", "agent://index.json"]
    : []),
  "agent://stub/other.json",
  "skill://stub-skill/SKILL.md",
  "stub://probe.txt",
  "ui://stub/app.html",
  ...(EXTRA ? [EXTRA] : []),
];

function rpc(body) {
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
  const ok = (result) => ({
    status: 200,
    body: { jsonrpc: "2.0", id: body.id, result },
  });
  const params = body.params ?? {};
  switch (body.method) {
    case "initialize":
      return ok({
        protocolVersion: params.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "resource-stub", version: "1" },
      });
    case "ping":
      return ok({});
    case "tools/list":
      return ok({
        tools: [
          {
            name: "show_app",
            description: "Shows the stub app.",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true },
            _meta: { ui: { resourceUri: "ui://stub/app.html" } },
          },
          {
            name: "show_note",
            description: "Shows a note.",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true },
          },
        ],
      });
    case "tools/call":
      return ok({ content: [{ type: "text", text: "stub app" }] });
    case "resources/list":
      return ok({ resources: URIS.map((uri) => ({ uri, name: uri })) });
    case "resources/templates/list":
      return ok({
        resourceTemplates: TEMPLATE
          ? [{ uriTemplate: TEMPLATE, name: TEMPLATE }]
          : [],
      });
    case "resources/read":
      return ok({
        contents: [{ uri: params.uri, text: `STUB:${params.uri}` }],
        _meta: { sawMeta: params._meta !== undefined },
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
  if (req.url !== "/mcp" || req.method !== "POST") {
    res.writeHead(req.url === "/mcp" ? 405 : 404, {
      "content-type": "application/json",
    });
    return res.end('{"error":"not_found"}');
  }
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
  req.on("end", () => {
    let body;
    try {
      body = JSON.parse(raw);
    } catch {}
    const reply = rpc(body);
    res.writeHead(
      reply.status,
      reply.body === null ? {} : { "content-type": "application/json" },
    );
    res.end(reply.body === null ? "" : JSON.stringify(reply.body));
  });
}).listen(8082);
