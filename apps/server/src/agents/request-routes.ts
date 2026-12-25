import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv, ServerDeps } from "../deps.js";
import { clientIp } from "../http/client-ip.js";
import { HttpError, readBody } from "../http/errors.js";
import { isWorkspace, type Principal, requireUser } from "../http/principal.js";
import {
  decideRequest,
  listRequests,
  MAX_SUMMARY,
  requestViews,
} from "./requests.js";
import { agentsOn } from "./routes.js";
import { accessTo, liveAccess } from "./shares.js";

// decidePersonalAgentRequestSchema (personal-agents.ts); only approve and deny apply to a change.
const Decision = z.strictObject({
  decision: z.enum([
    "deny",
    "allow_once",
    "always_allow",
    "approve",
    "turn_on",
  ]),
});

// The page puts "Waiting for <owner> to approve:" before the summary. In a colleague's agent the caller answers first (D67).
const ANSWER_ON_DESKTOP = {
  owner: " Approve or deny it in the OpenWork desktop app.",
  other: " It needs your answer first, in the OpenWork desktop app.",
};

/** D41: the change requests the caller may see, and their answer to one. */
export function agentRequestRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // Per route, not on a prefix: requireUser's 401 would otherwise make every path under it count as served.
  const guard = [requireUser(deps), agentsOn(deps)] as const;
  const caller = (c: Context<AppEnv>) => (c.var.principal as Principal).userId;
  const BASE = "/v1/personal-agents/:id/requests";

  // Polled every 1.5 s while a turn runs: Postgres only, no cluster call.
  app.get(BASE, ...guard, async (c) => {
    const a = await accessTo(deps, c.req.param("id"), caller(c));
    const items = await requestViews(deps.db, a, await listRequests(deps, a));
    const note = ANSWER_ON_DESKTOP[a.role === "owner" ? "owner" : "other"];
    // The page draws Approve and Deny from `canDecide`; a workspace has no decision route, so the summary says where to answer.
    return c.json({
      items: isWorkspace(c)
        ? items.map((r) => ({
            ...r,
            canDecide: [],
            summary:
              r.canDecide.length > 0
                ? r.summary.slice(0, MAX_SUMMARY - note.length) + note
                : r.summary,
          }))
        : items,
    });
  });

  app.post(`${BASE}/:rid/decision`, ...guard, async (c) => {
    const a = await liveAccess(deps, c.req.param("id"), caller(c));
    const { decision } = await readBody(c, Decision);
    if (decision !== "approve" && decision !== "deny")
      throw new HttpError(
        400,
        "invalid_request",
        "Only approve and deny apply to a change request.",
      );
    const r = await decideRequest(deps, a, c.req.param("rid"), decision, {
      userId: caller(c),
      ip: clientIp(c, deps.config),
    });
    return c.json((await requestViews(deps.db, a, [r]))[0]);
  });

  return app;
}
