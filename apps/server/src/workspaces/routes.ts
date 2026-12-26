import type { Config } from "@open-cowork/core";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import type { AppEnv, ServerDeps } from "../deps.js";
import { issueGrant, WEB_SCHEME } from "../desktop/handoff.js";
import { clientIp } from "../http/client-ip.js";
import { HttpError } from "../http/errors.js";
import { hostOf, isWorkspaceHost } from "../http/host.js";
import { memberAccess } from "../http/member-access.js";
import { notMemberPage } from "../http/pages.js";
import { PAGES_CSS, PAGES_CSS_PATH } from "../http/pages-css.js";
import { SAFE_METHODS } from "../http/principal.js";
import { slidingWindow } from "../http/rate-limit.js";
import { accessOf } from "../identity/access.js";
import { workspaceApi } from "./api-routes.js";
import { workspaceIdTokens } from "./id-token.js";
import { DEN_DASHBOARD_PATHS } from "./render.js";
import type { WorkspaceState } from "./service.js";
import {
  ENDED_JS,
  ENTER_JS,
  enterPage,
  REFUSALS,
  refusalPage,
  SHELL_SEED_JS,
  WAIT_JS,
  waitPage,
} from "./wait-page.js";

const GRANT_LIMIT = 10;
const GRANT_WINDOW_MS = 60_000;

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
      return c.redirect(
        `${new URL(config.publicUrl).protocol}//${host}/_cowork/enter`,
      );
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
  const isOwner = workspaceIdTokens(deps);
  const grantWait = slidingWindow(deps.now, GRANT_LIMIT, GRANT_WINDOW_MS);

  const scheme = new URL(config.publicUrl).protocol;
  const analytics = config.workspaces?.analytics;
  const assets: Record<string, string> = {
    [PAGES_CSS_PATH]: PAGES_CSS,
    "/_cowork/wait.js": WAIT_JS,
    "/_cowork/enter.js": ENTER_JS,
    "/_cowork/analytics.js": `window.__OCW_ANALYTICS__=${
      analytics
        ? JSON.stringify({
            key: analytics.posthogKey,
            host: analytics.posthogHost,
          })
        : "null"
    };\n${SHELL_SEED_JS}\n${ENDED_JS}`,
  };

  /**
   * `POST /_cowork/grant`: a `web` grant for the owner, proven by Envoy's ID token
   * (port 8080 is reachable without Envoy, so the Host alone proves nothing).
   */
  async function grant(c: Context<AppEnv>, userId: string, origin: string) {
    if (!(await isOwner(getCookie(c, "ws-id-token"), userId))) {
      return c.json({ error: "unauthorized" }, 401);
    }
    if ((await accessOf(deps.db, config, userId))?.isMember !== true) {
      return c.json({ error: "forbidden" }, 403);
    }
    const wait = grantWait(userId);
    if (wait > 0) {
      return c.json({ error: "rate_limited" }, 429, {
        "retry-after": String(wait),
      });
    }
    const token = await issueGrant(deps, {
      userId,
      scheme: WEB_SCHEME,
      ip: clientIp(c, config),
    });
    return c.json({
      url: `/den-auth?grant=${token}&denBaseUrl=${encodeURIComponent(origin)}`,
    });
  }

  return async (c, next) => {
    if (c.env?.wsOwner !== undefined) return next();
    const slug = isWorkspaceHost(c, config);
    if (slug === null) return next();
    c.header("cache-control", "no-store");
    const svc = deps.workspaces;
    if (svc === undefined) return c.json({ error: NOT_CONFIGURED }, 503);
    const get = c.req.method === "GET";
    const asset = get ? assets[c.req.path] : undefined;
    if (asset !== undefined) {
      const type = c.req.path.endsWith(".css") ? "css" : "javascript";
      return c.body(asset, 200, {
        "cache-control": "no-cache",
        "content-type": `text/${type}; charset=utf-8`,
      });
    }
    const owner = await svc.bySlug(slug);
    if (owner === null) return c.json({ error: "not_found" }, 404);
    const { userId } = owner;

    const path = c.req.path;
    const denDashboard = DEN_DASHBOARD_PATHS.some(
      (p) => path === p || path.startsWith(`${p}/`),
    );
    if (get && denDashboard) {
      return c.redirect(`${config.publicUrl}/home`);
    }
    const api = path.startsWith("/api/den/") || path.startsWith("/api/auth/");
    const minting = c.req.method === "POST" && path === "/_cowork/grant";
    if (api || minting) {
      // The app-wide Origin check runs after this middleware; these writes must come from this host's page.
      const origin = `${scheme}//${hostOf(c)}`;
      if (
        !SAFE_METHODS.has(c.req.method) &&
        c.req.header("origin") !== origin
      ) {
        return c.json({ error: "bad_origin" }, 403);
      }
      return api ? workspaceApi(c, app, userId) : grant(c, userId, origin);
    }
    // `webAuth` and `webAuthReturn` (the web UI's own sign-in link) are never read.
    let known: WorkspaceState | undefined;
    if (get && (path === "/" || path === "/_cowork/enter")) {
      known = await svc.status(userId);
      if (known === "ready") return c.html(enterPage());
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

    const state = known ?? (await svc.status(userId));
    if (state === "revoked") return notMember(c, config);
    if (get && c.req.path === "/_cowork/status") return c.json({ state });
    const suspended = get && state !== "starting";
    return c.json(
      { error: suspended ? "workspace_suspended" : "workspace_starting" },
      503,
    );
  };
}
