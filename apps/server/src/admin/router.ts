import { Hono } from "hono";
import type { AppEnv, ServerDeps } from "../deps.js";

/**
 * P6's admin API. Each route carries its own `requireAdmin(deps)`, so the
 * P4 and P5 admin routes mounted beside it never run that check twice.
 */
export function adminRoutes(_deps: ServerDeps): Hono<AppEnv> {
  return new Hono<AppEnv>();
}
