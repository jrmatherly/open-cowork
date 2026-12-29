import type { Context, Hono } from "hono";
import type { AppEnv } from "../deps.js";

/**
 * The slice of our API a workspace's web UI may call on its own `ws-` host, as
 * `/api/den/<path>`. Default deny: a route added later is not reachable here
 * until it is listed. `:id` is one segment of letters, digits, `_` and `-`.
 */
export const WORKSPACE_ROUTES: readonly {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
}[] = [
  { method: "POST", path: "/v1/auth/desktop-handoff/exchange" },
  { method: "POST", path: "/v1/me/active-organization" },
  // Refused there, with a message that says where to create a skill (`writerOf`).
  { method: "POST", path: "/v1/plugins" },
  // Refused there, with a message that says how a computer gets on the list.
  { method: "POST", path: "/v1/remote-devices" },
  ...[
    "/v1/me",
    "/v1/me/orgs",
    "/v1/me/desktop-config",
    "/v1/org",
    "/v1/features",
    "/v1/llm-providers",
    "/v1/mcp-connections",
    "/v1/mcp-connections/presets",
    "/v1/me/budget",
    "/v1/gateway/usage-limits/me",
    "/v1/gateway/usage/me",
    "/v1/marketplaces",
    "/v1/inference-providers",
    "/v1/inference-providers/device-share-options",
    "/v1/resources/marketplace-capabilities",
    "/v1/me/library",
    "/v1/remote-devices",
    // Read only: a script on the pod's page holds the owner's bearer, and an admin's could pin content for everyone.
    "/v1/apps",
    "/v1/apps/:id",
    "/v1/automations",
    "/v1/automations/:id",
    "/v1/automations/:id/runs",
    "/v1/automations/:id/sharing",
    "/v1/automation-runs/:id",
    "/v1/automation-runners",
    "/v1/shared-automations",
    // Agents: chat and read. What creates, changes, shares or approves is left to the desktop: a script on the
    // pod's page holds the member's bearer, so an approval here would not prove that a person gave it.
    "/v1/personal-agents",
    "/v1/personal-agents/:id/shares",
    "/v1/personal-agents/:id/tools",
    "/v1/personal-agents/:id/memory",
    "/v1/personal-agents/:id/standing-chat",
    "/v1/personal-agents/:id/standing-chat/files/:id",
    "/v1/personal-agents/:id/runs",
    "/v1/personal-agents/:id/runs/:id",
    "/v1/personal-agents/:id/requests",
  ].map((path) => ({ method: "GET" as const, path })),
  ...[
    "/v1/cloud-automations",
    // Refused there, with a message that says why nothing was created.
    "/v1/automations",
    "/v1/automations/:id/activate",
    "/v1/automations/:id/deactivate",
    "/v1/automations/:id/run",
    "/v1/automation-runs/:id/cancel",
    "/v1/personal-agents/:id/standing-chat",
    "/v1/personal-agents/:id/standing-chat/stop",
    "/v1/personal-agents/:id/standing-chat/images",
    "/v1/personal-agents/:id/run",
  ].map((path) => ({ method: "POST" as const, path })),
  { method: "PATCH", path: "/v1/automations/:id" },
  { method: "DELETE", path: "/v1/automations/:id" },
  // Refused there, with the 404 code the client's sharing page expects.
  { method: "PUT", path: "/v1/automations/:id/sharing" },
  { method: "PUT", path: "/v1/personal-agents/:id/chat" },
];

const ALLOWED = new RegExp(
  `^(?:${WORKSPACE_ROUTES.map((r) => `${r.method} ${r.path.replaceAll(":id", "[A-Za-z0-9_-]+")}`).join("|")})$`,
);

// Encoded dots and slashes, and doubled or back slashes, could reach another route after decoding.
const UNSAFE = /%2e|%2f|%5c|\/\/|\\/i;

const notFound = (c: Context<AppEnv>) => c.json({ error: "not_found" }, 404);

/**
 * `/api/den/v1/*` and `POST /api/auth/sign-out` on `wsOwner`'s host, re-dispatched
 * through `app` as the inner path with the owner bound and the cookie dropped: the
 * owner's workspace bearer is the only credential that works there.
 */
export async function workspaceApi(
  c: Context<AppEnv>,
  app: Hono<AppEnv>,
  wsOwner: string,
): Promise<Response> {
  const url = new URL(c.req.url);
  const rawPath = c.req.url.slice(url.origin.length).split("?")[0] ?? "";
  if (UNSAFE.test(rawPath)) return notFound(c);
  const method = c.req.method;
  const signOut = method === "POST" && rawPath === "/api/auth/sign-out";
  if (!signOut && !rawPath.startsWith("/api/den/")) return notFound(c);
  const inner = signOut ? rawPath : rawPath.slice("/api/den".length);
  // Joined as a string: resolved against the origin, `//host/...` would change the host.
  const target = new URL(`${url.origin}${inner}${url.search}`);
  if (!signOut && !ALLOWED.test(`${method} ${target.pathname}`)) {
    return notFound(c);
  }
  const headers = new Headers(c.req.raw.headers);
  headers.delete("cookie");
  const body = method === "GET" ? undefined : c.req.raw.body;
  return app.fetch(
    new Request(target, {
      method,
      headers,
      body,
      ...(body && { duplex: "half" }),
    } as RequestInit),
    { ...c.env, wsOwner },
  );
}
