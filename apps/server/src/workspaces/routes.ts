import type { Config } from "@open-cowork/core";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { isWorkspaceHost } from "../http/host.js";
import { memberAccess } from "../http/member-access.js";
import { notMemberPage } from "../http/pages.js";
import { workspaceApi } from "./api-routes.js";
import { REFUSALS, refusalPage, WAIT_JS, waitPage } from "./wait-page.js";

const NOT_CONFIGURED = "workspaces_not_configured";

const notMember = (c: Context<AppEnv>, config: Config) =>
  c.html(notMemberPage(config.pocketId.usersGroup), 403);

/** A known refusal as its page, or as JSON for a caller that asks for JSON over HTML; anything else is rethrown. */
function refusal(c: Context<AppEnv>, e: unknown) {
  const page = e instanceof HttpError ? REFUSALS[e.code] : undefined;
  if (page === undefined) throw e;
  const { code, status } = e as HttpError;
  if (code === "upstream_unavailable") c.header("retry-after", "60");
  const accept = c.req.header("accept") ?? "";
  if (accept.includes("application/json") && !accept.includes("text/html")) {
    throw e;
  }
  return c.html(refusalPage(page), status);
}

/**
 * A top-level visit, not an open tab's background traffic, a speculative load
 * or a frame another site embeds. A request with neither Sec-Fetch header is a
 * visit, so old clients still wake.
 */
function isVisit(c: Context): boolean {
  if ((c.req.header("sec-purpose") ?? "").includes("prefetch")) return false;
  // An open tab's socket reconnecting is background traffic, whatever its headers say.
  if (c.req.header("upgrade") !== undefined) return false;
  const mode = c.req.header("sec-fetch-mode");
  const dest = c.req.header("sec-fetch-dest");
  if (dest !== undefined) return dest === "document";
  return mode === undefined || mode === "navigate";
}

/** `GET /workspace` on the public host: create or resume the member's workspace, then send them to it. */
export function workspaceLauncherRoutes(deps: ServerDeps): Hono<AppEnv> {
  const { config } = deps;
  return new Hono<AppEnv>().get("/workspace", async (c) => {
    c.header("cache-control", "no-store");
    const access = await memberAccess(deps, config, c);
    if (access === "signed_out") {
      return c.redirect("/auth/sign-in?next=/workspace");
    }
    if (access === "not_member") return notMember(c, config);
    try {
      if (deps.workspaces === undefined)
        throw new HttpError(503, NOT_CONFIGURED);
      const { host, state } = await deps.workspaces.ensure(access.user.id);
      if (state === "revoked") return notMember(c, config);
      return c.redirect(`${new URL(config.publicUrl).protocol}//${host}/`);
    } catch (e) {
      return refusal(c, e);
    }
  });
}

/**
 * Every request on a `ws-*` host that reaches us. It calls `next()` only for a
 * request `workspaceApi` re-dispatched through `app` with the owner bound, so
 * nothing else (Better Auth, /v1, /device, the probes) is reachable directly.
 */
export function workspaceHostRoutes(
  deps: ServerDeps,
  app: Hono<AppEnv>,
): MiddlewareHandler<AppEnv> {
  const { config } = deps;
  const maxRunning = config.workspaces?.maxRunning ?? 0;
  return async (c, next) => {
    if (c.env?.wsOwner !== undefined) return next();
    const slug = isWorkspaceHost(c, config);
    if (slug === null) return next();
    c.header("cache-control", "no-store");
    const svc = deps.workspaces;
    if (svc === undefined) return c.json({ error: NOT_CONFIGURED }, 503);
    const get = c.req.method === "GET";
    if (get && c.req.path === "/_cowork/wait.js") {
      return c.body(WAIT_JS, 200, {
        "cache-control": "no-cache",
        "content-type": "text/javascript; charset=utf-8",
      });
    }
    const owner = await svc.bySlug(slug);
    if (owner === null) return c.json({ error: "not_found" }, 404);
    const { userId } = owner;

    const path = c.req.path;
    if (get && (path === "/dashboard" || path.startsWith("/dashboard/"))) {
      return c.redirect(`${config.publicUrl}/home`);
    }
    if (path.startsWith("/api/den/") || path.startsWith("/api/auth/")) {
      return workspaceApi(c, app, userId);
    }

    if (get && isVisit(c) && path !== "/_cowork/status") {
      try {
        const state = await svc.resume(userId);
        if (state === "revoked") return notMember(c, config);
        if (state === "full") {
          c.header("retry-after", "60");
          return c.html(waitPage("full", maxRunning), 503);
        }
        return c.html(waitPage("starting", maxRunning), 200);
      } catch (e) {
        return refusal(c, e);
      }
    }

    const state = await svc.status(userId);
    if (state === "revoked") return notMember(c, config);
    if (get && c.req.path === "/_cowork/status") return c.json({ state });
    const suspended = get && state !== "starting";
    return c.json(
      { error: suspended ? "workspace_suspended" : "workspace_starting" },
      503,
    );
  };
}
