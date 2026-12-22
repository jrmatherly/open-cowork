import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireUser } from "../http/principal.js";
import { agentsOn } from "./routes.js";
import { accessTo, liveAccess, requireRole } from "./shares.js";
import { storable, turnOf } from "./view.js";

// The client's sendPersonalAgentChatMessageSchema (personal-agents.ts), with our own limits.
const Send = z.strictObject({
  clientMessageId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,128}$/)
    .transform((s) => s.toLowerCase()),
  message: z.string().trim().max(16_000).refine(storable),
  attachments: z.array(z.unknown()).optional(),
  // Accepted and ignored (S9).
  references: z.unknown().optional(),
  handBack: z.boolean().optional(),
});

/** The standing chat: the thread from rows, a send that answers before the turn's Job starts, and Stop. */
export function agentChatRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // Per route, not on a prefix: requireUser's 401 would otherwise make every path under it count as served.
  const guard = [requireUser(deps), agentsOn(deps)] as const;
  // biome-ignore lint/style/noNonNullAssertion: the guard has checked it.
  const agents = () => deps.agents!;
  const caller = (c: Context<AppEnv>) => (c.var.principal as Principal).userId;
  // One thread per agent, so every route here is its owner's only.
  const BASE = "/v1/personal-agents/:id/standing-chat";

  // Polled every 1.5 s while a turn runs: Postgres only, no cluster call.
  app.get(BASE, ...guard, async (c) => {
    const a = await accessTo(deps, c.req.param("id"), caller(c));
    requireRole(a, "owner");
    return c.json({
      turns: (await agents().turns.thread(a.agent.id)).map(turnOf),
    });
  });

  // The client times out at 12 s, so the Job starts after the answer.
  app.post(BASE, ...guard, async (c) => {
    const a = await liveAccess(deps, c.req.param("id"), caller(c));
    requireRole(a, "owner");
    const body = await readBody(c, Send);
    if (body.attachments?.length)
      throw new HttpError(
        400,
        "invalid_request",
        "Images aren't available on this server.",
      );
    if (body.message === "")
      throw new HttpError(400, "invalid_request", "A message is required.");
    const { turn, created } = await agents().turns.send(a.agent, body);
    return c.json({ turn: turnOf(turn) }, created ? 201 : 200);
  });

  app.post(`${BASE}/stop`, ...guard, async (c) => {
    const a = await accessTo(deps, c.req.param("id"), caller(c));
    requireRole(a, "owner");
    await agents().turns.stop(a.agent.id);
    return c.json({ ok: true });
  });

  return app;
}
