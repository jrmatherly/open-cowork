// A stateless MCP server with one tool, `whoami`, which returns the Authorization header it received.
import { createServer } from "node:http";

const reply = (id, result) => ({ jsonrpc: "2.0", id, result });

createServer((req, res) => {
  if (req.method !== "POST") {
    res.writeHead(405);
    return res.end();
  }
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
  req.on("end", () => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      res.writeHead(400);
      return res.end();
    }
    if (!("id" in msg)) {
      res.writeHead(202);
      return res.end();
    }
    let body;
    if (msg.method === "initialize") {
      body = reply(msg.id, {
        protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "echo-mcp", version: "1" },
      });
    } else if (msg.method === "tools/list") {
      body = reply(msg.id, {
        tools: [
          {
            name: "whoami",
            description: "Echo the Authorization header",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true },
          },
        ],
      });
    } else if (msg.method === "tools/call") {
      body = reply(msg.id, {
        content: [
          {
            type: "text",
            text: req.headers.authorization ?? "(no authorization header)",
          },
        ],
      });
    } else if (msg.method === "ping") {
      body = reply(msg.id, {});
    } else {
      body = {
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: "Method not found" },
      };
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
}).listen(8080);
