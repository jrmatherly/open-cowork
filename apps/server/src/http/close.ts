// Copied from AI-OS-MultiUser apps/server/src/http/close.ts @ ff1417a8 (verbatim).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import type {
  IncomingMessage,
  RequestListener,
  Server,
  ServerResponse,
} from "node:http";
import { Server as NetServer, type Socket } from "node:net";
import type { ServerType } from "@hono/node-server";

/**
 * Every open connection of a tracked server, with how many requests it
 * carries now, and those that have carried one.
 */
type Seen = {
  open: Map<Socket, number>;
  answered: WeakSet<Socket>;
  stopping: boolean;
};
const seen = new WeakMap<object, Seen>();

/**
 * Notes which connections carry a request, so `closeWithin` can end the
 * others at once. Call it when the server is made, after its handler is set.
 */
export function trackRequests(server: Server): void {
  const state: Seen = {
    open: new Map(),
    answered: new WeakSet(),
    stopping: false,
  };
  seen.set(server, state);
  // A client may have sent a request before it saw our side end. It cannot be
  // answered, and the stop would finish under its handler, so it never runs.
  for (const handle of server.listeners("request") as RequestListener[]) {
    server.off("request", handle);
    server.on("request", (req: IncomingMessage, res: ServerResponse) => {
      if (req.socket.writableEnded) req.socket.destroy();
      else handle.call(server, req, res);
    });
  }
  server.on("connection", (socket: Socket) => {
    state.open.set(socket, 0);
    socket.once("close", () => state.open.delete(socket));
  });
  server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    const socket = req.socket;
    state.answered.add(socket);
    state.open.set(socket, (state.open.get(socket) ?? 0) + 1);
    res.once("close", () => {
      const left = (state.open.get(socket) ?? 1) - 1;
      if (state.open.has(socket)) state.open.set(socket, left);
      // Answered while stopping: nothing more is answered on it.
      if (state.stopping && left === 0) socket.end();
    });
  });
}

/**
 * Stops listening, then ends every connection still open after `graceMs`.
 * `close` alone waits for each one. A connection that has sent no request, as
 * a browser's spare ones have not, is not idle to Node, so it holds the close
 * until the client lets go, and a client could hold one open without any
 * token. On a tracked server those end at once and only requests under way
 * get the grace. A connection whose answer is sent is ended on our side and
 * closes when the client has read it all.
 */
export function closeWithin(
  server: ServerType,
  graceMs: number,
): Promise<void> {
  const state = graceMs === 0 ? undefined : seen.get(server);
  const closed = new Promise<void>((resolve, reject) => {
    const done = (e?: Error) => (e ? reject(e) : resolve());
    // The HTTP close also ends every connection it calls idle, and one whose
    // answer is written but not yet read is idle to it: a download would be
    // cut. A tracked server only stops listening, and the lines below end the rest.
    if (state === undefined) server.close(done);
    else NetServer.prototype.close.call(server, done);
  });
  const end = () => {
    if ("closeAllConnections" in server) server.closeAllConnections();
  };
  if (graceMs === 0) {
    end();
    return closed;
  }
  if (state !== undefined) {
    state.stopping = true;
    for (const [socket, requests] of state.open) {
      if (requests > 0) continue;
      // An answer may still be on its way: the response closes once the
      // kernel holds it, not once the client has read it. Ending our side
      // sends what is left, and the connection closes when the client closes
      // its own, or at Node's keep-alive timeout when it does not. One that
      // never asked for anything has nothing to wait for.
      if (state.answered.has(socket)) socket.end();
      else socket.destroy();
    }
  }
  const timer = setTimeout(end, graceMs);
  return closed.finally(() => clearTimeout(timer));
}
