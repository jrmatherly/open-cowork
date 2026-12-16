import { Hono } from "hono";
import { agentAdminRoutes } from "../agents/admin-routes.js";
import { automationAdminRoutes } from "../automations/admin-routes.js";
import type { AppEnv, ServerDeps } from "../deps.js";
import { auditRoutes } from "./audit.js";
import { mcpGrantRoutes } from "./mcp-grants.js";
import { orgConfigRoutes } from "./org-config.js";
import { upstreamConnectionRoutes } from "./upstream.js";
import { userRoutes } from "./users.js";
import { workspaceAdminRoutes } from "./workspaces.js";

/**
 * P6's admin API. Each route carries its own `requireAdmin(deps)`, so the
 * P4 and P5 admin routes mounted beside it never run that check twice.
 */
export function adminRoutes(deps: ServerDeps): Hono<AppEnv> {
  return new Hono<AppEnv>()
    .route("/", userRoutes(deps))
    .route("/", mcpGrantRoutes(deps))
    .route("/", upstreamConnectionRoutes(deps))
    .route("/", orgConfigRoutes(deps))
    .route("/", auditRoutes(deps))
    .route("/", workspaceAdminRoutes(deps))
    .route("/", automationAdminRoutes(deps))
    .route("/", agentAdminRoutes(deps));
}
