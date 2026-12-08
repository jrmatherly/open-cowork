// Stands in for open-cowork behind the route's `/` rule; the header marks that it answered.
import { createServer } from "node:http";

createServer((_req, res) => {
  res.writeHead(404, {
    "content-type": "application/json",
    "x-smoke-echo": "1",
  });
  res.end('{"error":"not_found"}');
}).listen(8080);
