import { Hono } from "hono";
import type { AppEnv, ServerDeps } from "../deps.js";
import { toErrorBody } from "../http/errors.js";
import { helperRpc } from "./helper-rpc.js";

/**
 * The `:8081` listener vMCP calls by Service name. Envoy never routes it, so it
 * has no host gate; the NetworkPolicy is its fence.
 */
export function internalApp(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.post("/mcp/helper", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      body = undefined;
    }
    const reply = helperRpc(body);
    if (reply.body === null) return c.body(null, reply.status);
    return c.json(reply.body, reply.status);
  });
  app.on(["GET", "DELETE"], "/mcp/helper", (c) =>
    c.json({ error: "method_not_allowed" }, 405),
  );

  app.notFound((c) => c.json({ error: "not_found" }, 404));
  app.onError((e, c) => {
    const [status, body] = toErrorBody(e);
    if (status === 500) {
      deps.log(`error: internal ${c.req.method} ${c.req.path} ${e.name}`);
    }
    return c.json(body, status);
  });
  return app;
}
