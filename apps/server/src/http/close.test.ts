// Copied from AI-OS-MultiUser apps/server/src/http/close.test.ts @ ff1417a8 (verbatim).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { createServer, get, type Server } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import { afterEach, expect, it } from "vitest";
import { closeWithin, trackRequests } from "./close.js";

const sockets: Socket[] = [];
afterEach(() => {
  for (const s of sockets.splice(0)) s.destroy();
});

async function listening(
  replyAfterMs = 0,
  tracked = false,
): Promise<[Server, number]> {
  const server = createServer((_req, res) => {
    setTimeout(() => res.end("ok"), replyAfterMs);
  });
  if (tracked) trackRequests(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return [server, (server.address() as AddressInfo).port];
}

/** A connection that sends nothing, as a browser's spare one does, and keeps its side open. */
async function spare(server: Server, port: number): Promise<void> {
  // The close must find it accepted: one still in the backlog holds nothing.
  const accepted = new Promise<void>((r) =>
    server.once("connection", () => r()),
  );
  sockets.push(connect({ port, host: "127.0.0.1", allowHalfOpen: true }));
  await accepted;
}

/** A request the server has begun to answer, and its body. */
async function underWay(
  server: Server,
  port: number,
): Promise<{ body: Promise<string> }> {
  const begun = new Promise<void>((r) => server.once("request", () => r()));
  const body = new Promise<string>((resolve, reject) => {
    get({ port, host: "127.0.0.1", agent: false }, (res) => {
      let text = "";
      res.on("data", (c: Buffer) => {
        text += c.toString();
      });
      res.on("end", () => resolve(text));
    }).on("error", reject);
  });
  await begun;
  // In an object: an async function would wait for a promise it returned.
  return { body };
}

it("a connection that sent no request does not hold the close past the grace", async () => {
  const [server, port] = await listening();
  await spare(server, port);
  const started = Date.now();
  await closeWithin(server, 200);
  // Node alone waits until the client lets go.
  expect(Date.now() - started).toBeLessThan(3_000);
});

it("with no grace the close ends such a connection at once", async () => {
  const [server, port] = await listening();
  await spare(server, port);
  const started = Date.now();
  await closeWithin(server, 0);
  expect(Date.now() - started).toBeLessThan(1_000);
});

it("a request answered within the grace gets its answer", async () => {
  const [server, port] = await listening(100);
  const { body } = await underWay(server, port);
  await closeWithin(server, 2_000);
  expect(await body).toBe("ok");
});

it("on a tracked server a connection that sent no request ends at once, whatever the grace", async () => {
  const [server, port] = await listening(0, true);
  await spare(server, port);
  const started = Date.now();
  await closeWithin(server, 60_000);
  expect(Date.now() - started).toBeLessThan(3_000);
});

it("on a tracked server a request under way is answered beside one, and the close follows its answer", async () => {
  const [server, port] = await listening(300, true);
  await spare(server, port);
  const { body } = await underWay(server, port);
  const started = Date.now();
  await closeWithin(server, 60_000);
  expect(await body).toBe("ok");
  expect(Date.now() - started).toBeLessThan(5_000);
});

it("on a tracked server an answer the client is still reading arrives whole", async () => {
  // More than the kernel's buffers take, so most of it waits in the server.
  const size = 32 * 1024 * 1024;
  const server = createServer((_req, res) => res.end(Buffer.alloc(size)));
  trackRequests(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  const answered = new Promise<void>((r) => server.once("request", () => r()));
  const client = connect(port, "127.0.0.1");
  sockets.push(client);
  client.pause();
  client.write("GET / HTTP/1.1\r\nhost: x\r\n\r\n");
  await answered;
  let got = 0;
  client.on("data", (c: Buffer) => {
    got += c.length;
  });
  const closed = closeWithin(server, 60_000);
  // Node's own close ends this connection here: its answer is written, so it counts as idle.
  await new Promise((r) => setTimeout(r, 200));
  client.resume();
  // The close waits for the client to have it all, not only for the kernel to hold it.
  await closed;
  expect(got).toBeGreaterThan(size);
});

it("on a tracked server a client that keeps an answered connection open holds the close to the keep-alive timeout, not the grace", async () => {
  const [server, port] = await listening(0, true);
  // Half open: it does not close its side when the server ends its own.
  const client = connect({ port, host: "127.0.0.1", allowHalfOpen: true });
  sockets.push(client);
  const answer = new Promise<void>((r) => client.once("data", () => r()));
  client.write("GET / HTTP/1.1\r\nhost: x\r\n\r\n");
  await answer;
  const started = Date.now();
  await closeWithin(server, 60_000);
  expect(Date.now() - started).toBeLessThan(10_000);
}, 15_000);

it("on a tracked server the close waits for a client that has not yet read an answer sent before it", async () => {
  // Small enough for the kernel to hold, so the response is over while the client has read nothing.
  const size = 16 * 1024;
  const server = createServer((_req, res) => res.end(Buffer.alloc(size)));
  trackRequests(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  const sent = new Promise<void>((r) =>
    server.once("request", (_req, res) => res.once("close", () => r())),
  );
  const client = connect(port, "127.0.0.1");
  sockets.push(client);
  client.pause();
  client.write("GET / HTTP/1.1\r\nhost: x\r\n\r\n");
  await sent;
  let got = 0;
  client.on("data", (c: Buffer) => {
    got += c.length;
  });
  let done = false;
  const closed = closeWithin(server, 60_000).then(() => {
    done = true;
  });
  await new Promise((r) => setTimeout(r, 300));
  expect(done).toBe(false);
  client.resume();
  await closed;
  expect(got).toBeGreaterThan(size);
});

it("on a tracked server a request sent as the stop begins never reaches the handler", async () => {
  const handled: string[] = [];
  const server = createServer((req, res) => {
    handled.push(req.url ?? "");
    setTimeout(() => res.end("ok"), req.url === "/late" ? 500 : 0);
  });
  trackRequests(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  const client = connect(port, "127.0.0.1");
  sockets.push(client);
  const answer = new Promise<void>((r) => client.once("data", () => r()));
  client.write("GET /first HTTP/1.1\r\nhost: x\r\n\r\n");
  await answer;
  const closed = closeWithin(server, 60_000);
  // Written before the client can have seen the server end its side.
  client.write("POST /late HTTP/1.1\r\nhost: x\r\ncontent-length: 0\r\n\r\n");
  await closed;
  await new Promise((r) => setTimeout(r, 100));
  expect(handled).toEqual(["/first"]);
});
