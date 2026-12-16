import { type Context, Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import type { Actor } from "../automations/service.js";
import type { AppEnv, ServerDeps } from "../deps.js";
import { clientIp } from "../http/client-ip.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireUser } from "../http/principal.js";
import { iso, storable } from "./view.js";

/** S2: agents need automations; 503 after the session check, with no cluster call. */
export const agentsOn =
  (deps: ServerDeps): MiddlewareHandler<AppEnv> =>
  async (_c, next) => {
    if (deps.agents === undefined)
      throw new HttpError(503, "automations_not_configured");
    await next();
  };

// The client's shapes (personal-agents.ts), parsed here: the contract package is a dev dependency.
const Access = z.enum(["allow", "ask", "block"]);
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const Key = z.string().trim().min(1).max(160);
const ToolPolicy = z
  .strictObject({
    connections: z.record(Key, Access).optional(),
    tools: z
      .record(
        Key,
        z.record(
          z
            .string()
            .min(1)
            .max(128)
            .refine(
              (n) => !LONE_SURROGATE.test(n),
              "Expected well-formed text",
            ),
          Access,
        ),
      )
      .optional(),
  })
  .refine(
    (p) => {
      const tools = Object.values(p.tools ?? {});
      const blocked = [
        ...Object.values(p.connections ?? {}),
        ...tools.flatMap((t) => Object.values(t)),
      ].filter((a) => a === "block").length;
      return (
        Object.keys(p.connections ?? {}).length <= 100 &&
        tools.length <= 100 &&
        tools.every((t) => Object.keys(t).length <= 200) &&
        blocked <= 200
      );
    },
    { message: "A tool policy names or blocks too many connections or tools." },
  );
const Name = z.string().trim().min(1).max(120).refine(storable);
const BRIEF_MAX = 20_000;
const Brief = z.string().trim().min(1).max(BRIEF_MAX).refine(storable);
const Budget = z.int().min(0).max(1_000_000_000_000).nullable();
const Target = z.enum(["desktop", "cloud"]);
const Create = z.strictObject({
  name: Name,
  brief: Brief,
  toolPolicy: ToolPolicy.optional(),
  // The proposal card sends these; only `never` is kept, in the brief.
  never: z
    .array(
      z.strictObject({
        app: z.string().trim().min(1).max(80).refine(storable),
        action: z.string().trim().min(1).max(120).refine(storable).optional(),
      }),
    )
    .max(20)
    .optional(),
  allow: z.array(z.unknown()).max(20).optional(),
  connectorNames: z.array(z.string()).max(50).optional(),
  defaultExecutionTarget: Target.optional(),
  monthlyBudgetMicros: Budget.optional(),
  idempotencyKey: z.string().trim().min(8).max(128).optional(),
});
const Patch = z
  .strictObject({
    name: Name.optional(),
    brief: Brief.optional(),
    toolPolicy: ToolPolicy.optional(),
    defaultExecutionTarget: Target.optional(),
    monthlyBudgetMicros: Budget.optional(),
  })
  .refine((b) => Object.keys(b).length > 0, {
    message: "At least one field is required",
  });
const Chat = z.object({
  workspaceId: z.string().trim().min(1).max(240),
  sessionId: z.string().trim().min(1).max(240),
});

const cloudOnly = (target: string | undefined) => {
  if (target === "desktop")
    throw new HttpError(
      400,
      "invalid_request",
      "Agents run in the cloud on this server.",
    );
};

/** S10 as reversed: a budget the desktop offers but nothing here would enforce. */
const noBudget = (budget: number | null | undefined) => {
  if (budget !== undefined && budget !== null)
    throw new HttpError(
      400,
      "invalid_request",
      "Agent budgets are not available on this server. Your own model budget applies.",
    );
};

/** The proposal card's "never" list, kept as the brief's last line so the model reads it. */
const briefOf = (
  brief: string,
  never: { app: string; action?: string }[] = [],
) => {
  if (never.length === 0) return brief;
  const line = never
    .map((n) => (n.action === undefined ? n.app : `${n.app} ${n.action}`))
    .join("; ");
  const all = `${brief}\nNever: ${line}`;
  if (all.length > BRIEF_MAX)
    throw new HttpError(
      400,
      "invalid_request",
      "The brief and its list of things to never do can be at most 20,000 characters.",
    );
  return all;
};

/** The desktop's personal agents (D37): each route answers only for the caller's own agents. */
export function agentRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // Per route, not on a prefix: requireUser's 401 would otherwise make every path under it count as served.
  const guard = [requireUser(deps), agentsOn(deps)] as const;
  // biome-ignore lint/style/noNonNullAssertion: the guard has checked it.
  const agents = () => deps.agents!;
  const svc = () => agents().service;
  const caller = (c: Context<AppEnv>) => (c.var.principal as Principal).userId;
  const actor = (c: Context<AppEnv>): Actor => ({
    userId: caller(c),
    ip: clientIp(c, deps.config),
  });
  const BASE = "/v1/personal-agents";

  app.get(BASE, ...guard, async (c) =>
    c.json({ items: await svc().list(caller(c)), nextCursor: null }),
  );

  app.post(BASE, ...guard, async (c) => {
    const body = await readBody(c, Create);
    cloudOnly(body.defaultExecutionTarget);
    noBudget(body.monthlyBudgetMicros);
    const { agent, created } = await svc().create(
      { ...body, brief: briefOf(body.brief, body.never) },
      actor(c),
    );
    return c.json(await svc().detail(agent), created ? 201 : 200);
  });

  app.patch(`${BASE}/:id`, ...guard, async (c) => {
    const a = await svc().live(c.req.param("id"), caller(c));
    const { defaultExecutionTarget, ...patch } = await readBody(c, Patch);
    cloudOnly(defaultExecutionTarget);
    noBudget(patch.monthlyBudgetMicros);
    // Only defaultExecutionTarget: nothing to store, so no write and no audit row.
    if (Object.keys(patch).length === 0) return c.json(await svc().detail(a));
    return c.json(
      await svc().detail(await svc().update(a.id, patch, actor(c))),
    );
  });

  app.delete(`${BASE}/:id`, ...guard, async (c) => {
    const a = await svc().owned(c.req.param("id"), caller(c));
    return c.json(
      await svc().detail(
        await svc().archive(a.id, actor(c), (id) => agents().turns.stop(id)),
      ),
    );
  });

  // Sent after every create; the client ignores the answer, so nothing is stored.
  app.put(`${BASE}/:id/chat`, ...guard, async (c) => {
    const a = await svc().owned(c.req.param("id"), caller(c));
    const body = await readBody(c, Chat);
    return c.json({
      chat: { agentId: a.id, ...body, updatedAt: iso(new Date(deps.now())) },
    });
  });

  // An empty catalogue keeps the computer, skills and logins UI off.
  app.get(`${BASE}/:id/tools`, ...guard, async (c) => {
    await svc().owned(c.req.param("id"), caller(c));
    return c.json({ connections: [], skills: [] });
  });

  app.get(`${BASE}/:id/memory`, ...guard, async (c) => {
    await svc().owned(c.req.param("id"), caller(c));
    return c.json({
      notes: "",
      version: 0,
      updatedAt: null,
      updatedBy: null,
      canEdit: false,
      routines: [],
    });
  });

  return app;
}
