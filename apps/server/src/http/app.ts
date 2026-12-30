// Copied from AI-OS-MultiUser apps/server/src/http/app.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { adminRoutes } from "../admin/router.js";
import { agentChatRoutes } from "../agents/chat-routes.js";
import { IMAGE_CSP } from "../agents/images.js";
import { agentRequestRoutes } from "../agents/request-routes.js";
import { agentRoutes } from "../agents/routes.js";
import { agentRoutineRoutes } from "../agents/routine-routes.js";
import { agentShareRoutes } from "../agents/share-routes.js";
import { artifactPageRoutes } from "../artifacts/browser-routes.js";
import { artifactRoutes } from "../artifacts/routes.js";
import { automationMemberRoutes } from "../automations/member-routes.js";
import { computerRoutes } from "../computers/routes.js";
import type { AppEnv, ServerDeps } from "../deps.js";
import { desktopAutomationRoutes } from "../desktop-automations/routes.js";
import { desktopRunnerRoutes } from "../desktop-runners/routes.js";
import { googleDirectRoutes } from "../direct/routes.js";
import { introspectRoutes } from "../mcp/introspect-route.js";
import { pageConnectionRoutes } from "../mcp/page-connection.js";
import { policyAdminRoutes } from "../mcp/policy/admin-routes.js";
import { tokenRoute } from "../mcp/token-route.js";
import { notificationRoutes } from "../notifications/routes.js";
import { cloudChatRoutes } from "../remote-sessions/cloud-chats.js";
import { remoteSessionRoutes } from "../remote-sessions/routes.js";
import { requestAdminRoutes } from "../requests/routes.js";
import { skillRequestAdminRoutes } from "../skills/admin-routes.js";
import { memberSkillRoutes } from "../skills/member-routes.js";
import { skillPageRoutes } from "../skills/pages-route.js";
import { upstreamAdminRoutes } from "../upstream/admin.js";
import { browserRoutes } from "../upstream/browser-routes.js";
import { connectionsRoute } from "../upstream/connections-route.js";
import { wellknownRoutes } from "../wellknown/routes.js";
import {
  workspaceHostRoutes,
  workspaceLauncherRoutes,
} from "../workspaces/routes.js";
import { HttpError, loggedPath, toErrorBody } from "./errors.js";
import { allowedOrigins, hostGate, isAdminHost } from "./host.js";
import { adminMeRoutes } from "./routes/admin-me.js";
import { appVersionRoutes } from "./routes/app-version.js";
import { budgetAdminRoutes, meBudgetRoute } from "./routes/budgets.js";
import { desktopAuthRoutes } from "./routes/desktop-auth.js";
import { directTransferRoutes } from "./routes/direct-transfers.js";
import { healthRoutes } from "./routes/health.js";
import { llmProvidersRoute } from "./routes/llm-providers.js";
import { meRoutes } from "./routes/me.js";
import { orgRoutes } from "./routes/org.js";
import {
  BRAND_LOGO_PATH,
  publicRoutes,
  SVG_LOGO_CSP,
} from "./routes/public.js";
import { quietRoutes } from "./routes/quiet.js";
import { isUnsized, SMALL_BODY_MAX, unsizedLimit } from "./unsized.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

// new code: admin API writes are JSON only.
const ADMIN_API = /^\/api\/admin(\/|$)/;
const JSON_TYPE = /^application\/json\s*(;|$)/i;

// new code: Better Auth checks its own routes' origin; /v1, /oauth and page connection clients send a bearer and no Origin.
const ORIGIN_EXEMPT =
  /^\/(api\/auth|v1|oauth)(\/|$)|^\/mcp\/agent\/connections\/[^/]+$/;

// new code: the paths that read a body before they know who sent it.
const SIGN_IN = /^\/(api\/auth|v1\/auth|device)(\/|$)/;

// new code: tokens and keys pass through these. Set after the handler, so an error answer carries it too.
const NO_STORE = /^\/(api|v1|mcp|oauth)(\/|$)/;

// The built admin portal: apps/web/dist, from src/http or dist/http.
const WEB_ROOT = fileURLToPath(new URL("../../../web/dist/", import.meta.url));

// Images only from this server, which also closes a route for leaking data through an image address.
const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

/**
 * Route groups mount in a fixed order, and later plans insert theirs by
 * position: the admin host's / (P6), health, public (P2), desktopAuth (P2), /api/auth/*, v1 (P2, P4,
 * P5), admin (P6), static /admin/*, then the 404. Of /mcp only the page connections
 * (D108) are ours: the gateway sends the rest to vMCP (P4).
 */
export function createApp(
  deps: ServerDeps,
  opts: { webRoot?: string } = {},
): Hono<AppEnv> {
  const webRoot = opts.webRoot ?? WEB_ROOT;
  const app = new Hono<AppEnv>();

  // On every response, so no HTML answer can miss them.
  app.use(async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
      // new code: a route may set its own referrer policy (/device's form needs a real Origin). Any other CSP is replaced by ours, except two exact ones: the logo route's, which allows inline SVG styles and nothing else, and an agent image's, which allows nothing.
      const kept =
        name === "referrer-policy"
          ? c.res.headers.has(name)
          : name === "content-security-policy" &&
            (c.res.headers.get(name) === IMAGE_CSP ||
              (c.req.path === BRAND_LOGO_PATH &&
                c.res.headers.get(name) === SVG_LOGO_CSP));
      if (!kept) c.header(name, value);
    }
  });

  // Method, path, status, duration and whether no route answered: never a body, a query string or a header.
  app.use(async (c, next) => {
    // A ws- host's re-dispatched call was logged once already, under its outer path.
    if (c.env?.wsOwner !== undefined) return next();
    const start = performance.now();
    await next();
    const ms = Math.round(performance.now() - start);
    // new code: marks a 404 that no route answered.
    const mark = c.get("unrouted") ? " unrouted" : "";
    deps.log(`${c.req.method} ${loggedPath(c)} ${c.res.status} ${ms}ms${mark}`);
  });

  app.use(async (c, next) => {
    await next();
    // new code: the logo is public and the same for everyone, so it may be cached.
    if (NO_STORE.test(c.req.path) && c.req.path !== BRAND_LOGO_PATH)
      // new code: Envoy compresses a response unless it carries no-transform, which would break the client's exact-length check.
      c.header(
        "cache-control",
        c.res.headers.get("cache-control")?.includes("no-transform")
          ? "no-store, no-transform"
          : "no-store",
      );
  });

  // new code: before anything that reads the request, so a wrong host learns nothing but 404.
  app.use(hostGate(deps.config));
  // new code: P7's ws-* hosts, answered in full before the Origin check and every route group.
  if (deps.config.workspaces !== undefined) {
    app.use(workspaceHostRoutes(deps, app));
  }

  app.use(async (c, next) => {
    const sent = c.req.header("origin");
    if (
      !SAFE_METHODS.has(c.req.method) &&
      !ORIGIN_EXEMPT.test(c.req.path) &&
      // new code: each host accepts only its own origin (R3).
      (sent === undefined || !allowedOrigins(c, deps.config).includes(sent))
    ) {
      throw new HttpError(
        403,
        "bad_origin",
        "The request came from another site",
      );
    }
    // new code: a form or text/plain post is a simple request a browser sends cross-site with no preflight.
    if (
      !SAFE_METHODS.has(c.req.method) &&
      ADMIN_API.test(c.req.path) &&
      !JSON_TYPE.test(c.req.header("content-type") ?? "")
    ) {
      throw new HttpError(
        415,
        "unsupported_media_type",
        "Send the request as application/json",
      );
    }
    await next();
  });

  const upTo = (maxSize: number) =>
    bodyLimit({
      maxSize,
      onError: () => {
        throw new HttpError(
          413,
          "payload_too_large",
          "The request body is too large",
        );
      },
    });
  const appLimit = upTo(8 * 1024 * 1024);
  // new code: these read a small form or JSON from anyone.
  const signInLimit = upTo(SMALL_BODY_MAX);
  // new code: D62's cloud send has its own limit, checked after sign-in (remote-sessions/routes.ts); a body that states no size gets a small one.
  app.use((c, next) =>
    c.req.method === "POST" && c.req.path === "/v1/remote-sessions/send"
      ? next()
      : isUnsized(c)
        ? unsizedLimit(c, next)
        : (SIGN_IN.test(c.req.path) ? signInLimit : appLimit)(c, next),
  );

  // new code: ahead of the desktop handoff's GET /, which must not answer the admin host.
  app.get("/", (c, next) =>
    isAdminHost(c, deps.config) ? c.redirect("/admin/") : next(),
  );
  app.route("/", healthRoutes(deps));
  // new code: P2's public and desktop sign-in routes.
  app.route("/", publicRoutes(deps));
  // new code: P7's launcher.
  if (deps.config.workspaces !== undefined) {
    app.route("/", workspaceLauncherRoutes(deps));
  }
  app.route("/", desktopAuthRoutes(deps));
  // new code: one Better Auth instance per host, each with its own baseURL and cookie names.
  app.all("/api/auth/*", async (c) => {
    const auth = isAdminHost(c, deps.config) ? deps.adminAuth : deps.auth;
    const r = await auth.handler(c.req.raw);
    // new code: Better Auth's own 404s are plain text or empty, not our error body.
    if (
      r.status === 404 &&
      !JSON_TYPE.test(r.headers.get("content-type") ?? "")
    )
      return c.notFound();
    return r;
  });
  // new code: P2's /v1/me routes, not the source's.
  app.route("/", meRoutes(deps));
  app.route("/", orgRoutes(deps));
  // new code: Wave 3 member skills.
  app.route("/", memberSkillRoutes(deps));
  app.route("/", skillPageRoutes(deps));
  app.route("/", appVersionRoutes());
  app.route("/", directTransferRoutes());
  app.route("/", quietRoutes());
  // new code: the Google transfers we do serve.
  app.route("/", googleDirectRoutes(deps));
  // P4, P5: the rest of v1.
  app.route("/", tokenRoute(deps));
  app.route("/", introspectRoutes(deps));
  // new code: D108's app pages on desktops.
  app.route("/", pageConnectionRoutes(deps));
  app.route("/", connectionsRoute(deps));
  app.route("/", browserRoutes(deps));
  app.route("/", llmProvidersRoute(deps));
  app.route("/", meBudgetRoute(deps));
  // new code: C1's member automations.
  app.route("/", automationMemberRoutes(deps));
  // new code: C2's personal agents.
  app.route("/", agentRoutes(deps));
  app.route("/", agentShareRoutes(deps));
  app.route("/", agentChatRoutes(deps));
  app.route("/", agentRoutineRoutes(deps));
  app.route("/", agentRequestRoutes(deps));
  // new code: C3's remote sessions.
  app.route("/", remoteSessionRoutes(deps));
  // new code: Wave 2 cloud chats.
  app.route("/", cloudChatRoutes(deps));
  // new code: Wave 3 desktop runners.
  app.route("/", desktopRunnerRoutes(deps));
  // new code: Wave 3 desktop automations.
  app.route("/", desktopAutomationRoutes(deps));
  // new code: Wave 3 computers.
  app.route("/", computerRoutes(deps));
  // new code: Wave 2 notifications.
  app.route("/", notificationRoutes(deps));
  // new code: Wave 2 saved artifacts.
  app.route("/", artifactRoutes(deps));
  // new code: Wave 3 live artifacts.
  app.route("/", artifactPageRoutes(deps));
  // new code: P6's OpenCode CLI origin, on the public host only.
  app.route("/", wellknownRoutes(deps));
  // P6: the rest of admin, each behind requireAdmin.
  // new code: P2's /api/admin/me.
  app.route("/", adminMeRoutes(deps));
  app.route("/", policyAdminRoutes(deps));
  app.route("/", upstreamAdminRoutes(deps));
  app.route("/", budgetAdminRoutes(deps));
  // new code: Wave 2 member requests.
  app.route("/", requestAdminRoutes(deps));
  // new code: Wave 3 skill share requests.
  app.route("/", skillRequestAdminRoutes(deps));
  // new code: P6's own admin routes.
  app.route("/", adminRoutes(deps));

  // The portal under /admin/, which routes on the client. Without a build
  // (the server's own tests, a dev checkout) its paths fall through to 404.
  if (existsSync(webRoot)) {
    const strip = (path: string) => path.replace(/^\/admin/, "");
    const file = serveStatic({ root: webRoot, rewriteRequestPath: strip });
    const page = serveStatic({ root: webRoot, path: "index.html" });
    // new code: serveStatic's onFound runs after the body is made, too late for a header here.
    const cached =
      (serve: MiddlewareHandler<AppEnv>): MiddlewareHandler<AppEnv> =>
      async (c, next) => {
        const r = await serve(c, next);
        // Not found: serve passed the request on and its answer is not a Response.
        if (!(r instanceof Response)) return r;
        // Hashed files never change. Pages are revalidated, so an upgrade cannot leave one pointing at files that are gone.
        r.headers.set(
          "cache-control",
          c.req.path.startsWith("/admin/assets/")
            ? "public, max-age=31536000, immutable"
            : "no-cache",
        );
        return r;
      };
    app.get("/admin", (c) => c.redirect("/admin/"));
    app.get("/admin/*", cached(file));
    // A missing asset is a 404, never the page: a script answered as HTML fails silently.
    app.get("/admin/*", (c, next) =>
      c.req.path.startsWith("/admin/assets/") ? next() : cached(page)(c, next),
    );
  }

  app.notFound((c) => {
    // new code: the request log reads it.
    c.set("unrouted", true);
    return c.json({ error: "not_found" }, 404);
  });
  app.onError((e, c) => {
    const [status, body] = toErrorBody(e);
    // The name only: a message can carry database text or a value.
    if (status === 500) {
      deps.log(`error: ${c.req.method} ${loggedPath(c)} ${e.name}`);
    }
    return c.json(body, status);
  });
  return app;
}
