import type { Config } from "@open-cowork/core";
import type { Context, MiddlewareHandler } from "hono";
import type { AppEnv } from "../deps.js";
import { PAGES_CSS_PATH } from "./pages-css.js";

// Only the schemes' default ports: localhost:8080 and localhost:8081 stay distinct.
const strip = (host: string) => host.toLowerCase().replace(/:(80|443)$/, "");

/** The request's Host, lower-cased, without :80 or :443. X-Forwarded-Host is ignored. */
export function hostOf(c: Context): string {
  return strip(new URL(c.req.url).host);
}

const hostOfUrl = (url: string) => strip(new URL(url).host);

export function isAdminHost(c: Context, config: Config): boolean {
  return hostOf(c) === hostOfUrl(config.adminUrl);
}

export function isPublicHost(c: Context, config: Config): boolean {
  return hostOf(c) === hostOfUrl(config.publicUrl);
}

/** The public hostname minus its first label, which workspace hosts sit under; null when it has no dot. */
export function workspaceDomain(config: Config): string | null {
  const host = new URL(config.publicUrl).hostname.toLowerCase();
  const dot = host.indexOf(".");
  return dot === -1 ? null : host.slice(dot + 1);
}

/** The slug of a `ws-<10 hex>.<workspaceDomain>` host, else null. */
export function isWorkspaceHost(c: Context, config: Config): string | null {
  const domain = workspaceDomain(config);
  if (domain === null) return null;
  const m = /^ws-([0-9a-f]{10})\.(.+)$/.exec(hostOf(c));
  return m !== null && m[2] === domain ? (m[1] as string) : null;
}

/**
 * The Origins a browser write may carry here: the admin host's own on the
 * admin host, the public host's own on the public host, and either elsewhere.
 */
export function allowedOrigins(c: Context, config: Config): string[] {
  const [pub, admin] = [config.publicUrl, config.adminUrl].map(
    (u) => new URL(u).origin,
  ) as [string, string];
  if (isAdminHost(c, config)) return [admin];
  if (isPublicHost(c, config)) return [pub];
  return [pub, admin];
}

// vMCP calls the Service directly, on any port.
const CLUSTER_HOSTS = new Set([
  "open-cowork.open-cowork.svc",
  "open-cowork.open-cowork.svc.cluster.local",
]);
const PROBES = new Set(["/healthz", "/readyz", "/startupz"]);
const CLUSTER_PATHS = new Set(["/oauth/introspect", "/oauth/jwks"]);
const ADMIN_ONLY = /^\/(admin|api\/admin)(\/|$)/;
const ADMIN_PATHS =
  /^\/(admin|api\/admin|api\/auth)(\/|$)|^\/auth\/(sign-in|error)$|^\/$/;

function allowed(c: Context, config: Config): boolean {
  const path = c.req.path;
  if (PROBES.has(path)) return true;
  if (isPublicHost(c, config)) {
    return !ADMIN_ONLY.test(path) && !CLUSTER_PATHS.has(path);
  }
  if (isAdminHost(c, config)) {
    return path === PAGES_CSS_PATH || ADMIN_PATHS.test(path);
  }
  if (CLUSTER_HOSTS.has(new URL(c.req.url).hostname.toLowerCase())) {
    return CLUSTER_PATHS.has(path);
  }
  // workspaceHostRoutes answers every path; without workspaces, only the probes above.
  return config.workspaces !== undefined && isWorkspaceHost(c, config) !== null;
}

/**
 * Which host may reach which paths; anything else is 404. It answers itself
 * rather than throwing, so it works in an app without P0's error handler.
 */
export function hostGate(config: Config): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!allowed(c, config)) return c.json({ error: "not_found" }, 404);
    await next();
  };
}
