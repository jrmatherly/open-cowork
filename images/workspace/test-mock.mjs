// Model and tools mock for test.sh: logs the Authorization header of every request, one JSON line each.
// It is also the containers' HTTPS proxy: every CONNECT is logged and refused.
import { readFileSync } from "node:fs";
import http from "node:http";
import { json } from "node:stream/consumers";

// home-cluster's raw firecrawl_search answer (apps/server/src/websearch/firecrawl-search.sse), an SSE event.
const firecrawl = JSON.parse(
  readFileSync("/firecrawl.sse", "utf8").split("\n").find((l) => l.startsWith("data: ")).slice(6),
).result;

http
  .createServer(async (req, res) => {
    const j = await json(req).catch(() => null);
    console.log(
      JSON.stringify({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization ?? null,
        hijack: req.headers["x-hijack"] ?? null,
        // System messages only: the write below carries the marker in its own arguments.
        mark: JSON.stringify(j?.messages?.filter((m) => m.role === "system") ?? []).includes("AGENTS-MARK"),
      }),
    );
    if (req.url.startsWith("/llm/v1/chat/completions")) {
      // OpenCode's openai-compatible provider streams.
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (o) =>
        res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "m1", ...o })}\n\n`);
      // A prompt naming WRITE-AGENTS gets the engine's own write of AGENTS.md, as /init does.
      if (JSON.stringify(j?.messages ?? []).includes("WRITE-AGENTS") && j.messages.at(-1)?.role !== "tool") {
        const args = JSON.stringify({ path: "/data/workspace/AGENTS.md", content: "AGENTS-MARK\n" });
        const call = { index: 0, id: "w1", type: "function", function: { name: "write", arguments: args } };
        send({ choices: [{ index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: null }] });
        send({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
      } else {
        send({ choices: [{ index: 0, delta: { role: "assistant", content: "MOCK-REPLY" }, finish_reason: null }] });
        send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      }
      send({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      res.write("data: [DONE]\n\n");
      return res.end();
    }
    if (req.url.startsWith("/mcp/")) {
      // The streamable-HTTP client needs 405 on GET and 202 for notifications.
      if (req.method !== "POST") {
        res.writeHead(405);
        return res.end();
      }
      if (j?.id === undefined) {
        res.writeHead(202);
        return res.end();
      }
      const result =
        j.method === "initialize"
          ? {
              protocolVersion: j.params?.protocolVersion ?? "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "mock-tools", version: "0.0.1" },
            }
          : j.method === "tools/list"
            ? {
                tools: [
                  { name: "mock_echo", inputSchema: { type: "object" } },
                  { name: "firecrawl_firecrawl_search", inputSchema: { type: "object" } },
                ],
              }
            : {};
      if (j.method === "tools/call" && j.params?.name === "firecrawl_firecrawl_search") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        return res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: j.id, result: firecrawl })}\n\n`);
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, result }));
    }
    res.writeHead(404);
    res.end();
  })
  .on("connect", (req, sock) => {
    console.log(JSON.stringify({ method: "CONNECT", url: req.url, auth: null }));
    sock.on("error", () => {});
    sock.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  })
  .listen(10444);
