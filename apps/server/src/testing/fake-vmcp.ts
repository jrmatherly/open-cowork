import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Db } from "@open-cowork/core";
import { compilePolicy } from "../mcp/cedar/compile.js";

type Answer = (res: ServerResponse) => void;
export type VmcpCall = {
  url: string;
  method: string;
  headers: Record<string, unknown>;
  // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
  body: any;
};

/** Longer than a run may take, so a test sees the caller's limit and never this one. */
const GIVE_UP_MS = 20_000;

/** A JSON-RPC answer whose result is `result`. */
export const answers =
  (result: unknown): Answer =>
  (res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
  };
export const structured = (v: unknown) =>
  answers({
    content: [{ type: "text", text: JSON.stringify(v) }],
    structuredContent: v,
  });
export const refuses =
  (status: number): Answer =>
  (res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end('{"jsonrpc":"2.0","id":1,"error":{"code":-32001,"message":"no"}}');
  };
export const hangs: Answer = () => {};

/** vMCP over real HTTP, so an aborted or dropped answer behaves as in production. `tools` sets the answer by tool name, page address or, for a list, method. */
export async function startFakeVmcp() {
  const calls: VmcpCall[] = [];
  const tools = new Map<string, Answer>();
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw === "" ? undefined : JSON.parse(raw);
    calls.push({
      url: String(req.headers["x-asked"]),
      method: req.method ?? "",
      headers: req.headers,
      body,
    });
    const timer = setTimeout(() => res.destroy(), GIVE_UP_MS);
    res.on("close", () => clearTimeout(timer));
    const { name, uri } = body?.params ?? {};
    (tools.get(name ?? uri ?? body?.method) ?? refuses(403))(res);
  });
  // Else a busy test's next fetch can take a kept socket the server has just closed (ECONNRESET).
  server.keepAliveTimeout = 0;
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    calls,
    tools,
    fetch: ((input: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("x-asked", String(input));
      return fetch(`http://127.0.0.1:${port}`, { ...init, headers });
    }) as typeof globalThis.fetch,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
export type FakeVmcp = Awaited<ReturnType<typeof startFakeVmcp>>;

/** Records a policy version as if it had been published. */
export const seedPolicy = (
  db: Db,
  cedar_text = compilePolicy([], []).text,
  status: "applied" | "pending" = "applied",
  applied_at = new Date(),
) =>
  db.kysely
    .insertInto("app.mcp_policy_versions")
    .values({
      cedar_text,
      sha256: Buffer.alloc(32),
      status,
      applied_at: status === "applied" ? applied_at : null,
      created_by: "admin",
    })
    .execute();

export const seedBackends = (db: Db, ...ids: string[]) =>
  db.kysely
    .insertInto("app.mcp_backends")
    .values(
      ids.map((id) => ({
        id,
        kind: "entry" as const,
        cr_name: id,
        title: id,
        synced_at: new Date(),
      })),
    )
    .onConflict((oc) => oc.column("id").doNothing())
    .execute();
