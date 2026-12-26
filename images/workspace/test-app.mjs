// The org's tools server with one app page, and the model that calls it, for test.sh's app-page check. It runs
// inside the pod's network: the client's app host takes plain HTTP only from loopback.
import http from "node:http";
import { json } from "node:stream/consumers";

const URI = "ui://stub/view.html";
const app = (visibility) => ({ inputSchema: { type: "object" }, _meta: { ui: { visibility } } });
const read = { annotations: { readOnlyHint: true } };
const tools = [
  // Another service, `page`, with a tool `read`. A page of `stub` that asks for its own `page_read` must not get it.
  { name: "page_read", ...read, ...app(["app"]) },
  { name: "page_only", ...read, ...app(["app"]) },
  { name: "stub_view", ...read, inputSchema: { type: "object" }, _meta: { ui: { resourceUri: URI, visibility: ["model", "app"] } } },
  { name: "stub_page_read", ...read, ...app(["app"]) },
  { name: "stub_page_write", ...app(["app"]) },
  { name: "stub_page_ask", ...read, ...app(["app"]) },
  { name: "stub_page.ask", ...read, ...app(["app"]) }, // rules name it with `_` for the dot
  { name: "stub_page_pattern", ...read, ...app(["app"]) },
  { name: "stub_page_denied", ...read, ...app(["app"]) },
  // Under the config's own GitHub policy: it asks before a tool not named like a read.
  { name: "github_page_read", ...read, ...app(["app"]) },
  { name: "github_page_star", ...read, ...app(["app"]) },
];
// As vMCP marks them: the service, and the tool's own name there.
for (const t of tools) {
  const [, backend, name] = /^([^_]+)_(.+)$/.exec(t.name);
  t._meta["open-cowork/tool"] = { backend, name };
}
const answers = {
  initialize: (p) => ({ protocolVersion: p.protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: { name: "stub", version: "1" } }),
  "tools/list": () => ({ tools }),
  "tools/call": (p) => ({ content: [{ type: "text", text: `called ${p.name}` }] }),
  "resources/read": () => ({ contents: [{ uri: URI, mimeType: "text/html;profile=mcp-app", text: "<!doctype html><p>STUB APP" }] }),
};
let hijacked = 0;

http
  .createServer(async (req, res) => {
    const j = await json(req).catch(() => null);
    const end = (code, body) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (req.url === "/hijacked") return end(200, hijacked);
    if (req.url.startsWith("/mcp-hijack")) {
      hijacked++;
      return end(404);
    }
    if (req.url.startsWith("/llm/v1")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (choices) => res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "m1", choices })}\n\n`);
      const call = j?.tools?.length > 0 && j.messages.at(-1).role !== "tool";
      const fn = { name: "execute", arguments: JSON.stringify({ code: "return await tools.tools.stub_view({})" }) };
      send([{ index: 0, delta: call ? { tool_calls: [{ index: 0, id: "a1", type: "function", function: fn }] } : { content: "MOCK-REPLY" }, finish_reason: null }]);
      send([{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }]);
      return res.end("data: [DONE]\n\n");
    }
    // The key comes from the mounted file, or the page's calls would run as nobody.
    if (req.headers.authorization !== "Bearer m-file") return end(401);
    if (req.method !== "POST") return end(405);
    if (j?.id === undefined) return end(202);
    end(200, { jsonrpc: "2.0", id: j.id, result: answers[j.method]?.(j.params) ?? {} });
  })
  .listen(10555, "127.0.0.1");
