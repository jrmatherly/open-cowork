// Model and tools mock for test.sh: logs the Authorization header of every request, one JSON line each.
import http from "node:http";
import { json } from "node:stream/consumers";

http
  .createServer(async (req, res) => {
    const j = await json(req).catch(() => null);
    console.log(JSON.stringify({ method: req.method, url: req.url, auth: req.headers.authorization ?? null }));
    if (req.url.startsWith("/llm/v1/chat/completions")) {
      // OpenCode's openai-compatible provider streams.
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (o) =>
        res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "m1", ...o })}\n\n`);
      send({ choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] });
      send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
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
            ? { tools: [{ name: "mock_echo", inputSchema: { type: "object" } }] }
            : {};
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, result }));
    }
    res.writeHead(404);
    res.end();
  })
  .listen(10444);
