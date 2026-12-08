// Serves the real built helper (dist/mcp/helper-rpc.js), so the smoke test exercises Task 10's logic, not a copy.
import { createServer } from "node:http";
import { helperRpc } from "./helper-rpc.js";

createServer((req, res) => {
  if (req.url !== "/mcp/helper") {
    res.writeHead(404, { "content-type": "application/json" });
    return res.end('{"error":"not_found"}');
  }
  if (req.method !== "POST") {
    res.writeHead(405, { "content-type": "application/json" });
    return res.end('{"error":"method_not_allowed"}');
  }
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
  req.on("end", () => {
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      body = undefined;
    }
    const reply = helperRpc(body);
    res.writeHead(
      reply.status,
      reply.body === null ? {} : { "content-type": "application/json" },
    );
    res.end(reply.body === null ? "" : JSON.stringify(reply.body));
  });
}).listen(8081);
