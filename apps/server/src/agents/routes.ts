import { type Context, Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import type { Actor } from "../automations/service.js";
import type { AppEnv, ServerDeps } from "../deps.js";
import { clientIp } from "../http/client-ip.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireUser } from "../http/principal.js";
import { agentToolCatalogue } from "./catalogue.js";
import {
  appendNote,
  MEMORY_MAX,
  MEMORY_NOTE_MAX,
  type MemoryRow,
  memoryOf,
  oneLine,
  readMemory,
  writeMemory,
} from "./memory.js";
import { askOwner } from "./requests.js";
import { personOf } from "./service.js";
import {
  type AgentAccess,
  accessTo,
  asOwner,
  liveAccess,
  requireRole,
} from "./shares.js";
import { iso, storable, toolPolicyChange } from "./view.js";

/** S2: agents need automations; 503 after the session check, with no cluster call. */
export const agentsOn =
  (deps: ServerDeps): MiddlewareHandler<AppEnv> =>
  async (_c, next) => {
    if (deps.agents === undefined)
      throw new HttpError(503, "automations_not_configured");
    await next();
  };

// The client's shapes (personal-agents.ts), written by hand.
const Access = z.enum(["allow", "ask", "block"]);
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const Key = z.string().trim().min(1).max(160);
export const ToolPolicy = z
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
      ].filter((a) => a !== "allow").length; // B5: ask acts as block.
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
const MemoryPut = z.strictObject({
  notes: z.string().max(MEMORY_MAX).refine(storable),
  expectedVersion: z.int().min(0).max(2_147_483_647),
});
const MemoryNote = z.strictObject({
  note: z
    .string()
    .trim()
    .overwrite(oneLine)
    .min(1)
    .max(MEMORY_NOTE_MAX)
    .refine(storable),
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

/** AM9: cut in UTF-16 units, never mid-pair; a cut in code points could pass Name's max(120). */
const copyName = (name: string) => {
  const c = name.charCodeAt(114);
  return `${name.slice(0, c >= 0xd800 && c <= 0xdbff ? 114 : 115).trimEnd()} copy`;
};

/** The desktop's personal agents (D37): each route answers only for the caller's own agents and those shared with them. */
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
  const catalogue = agentToolCatalogue(deps);

  app.get(BASE, ...guard, async (c) =>
    c.json({ items: await svc().list(caller(c)), nextCursor: null }),
  );

  app.post(BASE, ...guard, async (c) => {
    const body = await readBody(c, Create);
    cloudOnly(body.defaultExecutionTarget);
    const { agent, created } = await svc().create(
      { ...body, brief: briefOf(body.brief, body.never) },
      actor(c),
    );
    return c.json(await svc().detail(asOwner(agent)), created ? 201 : 200);
  });

  app.patch(`${BASE}/:id`, ...guard, async (c) => {
    const a = await liveAccess(deps, c.req.param("id"), caller(c));
    requireRole(a, "owner", "manager");
    const { defaultExecutionTarget, ...patch } = await readBody(c, Patch);
    cloudOnly(defaultExecutionTarget);
    if (patch.monthlyBudgetMicros !== undefined) requireRole(a, "owner");
    const { name, brief, toolPolicy } = patch;
    if (a.role === "manager" && (brief ?? toolPolicy) !== undefined) {
      if (name !== undefined)
        throw new HttpError(
          400,
          "invalid_request",
          "Rename the agent on its own.",
        );
      const tools = toolPolicyChange(a.agent.tool_policy, {
        connections: {},
        tools: {},
        ...(toolPolicy ?? a.agent.tool_policy),
      });
      const newBrief = brief !== undefined && brief !== a.agent.brief;
      const newTools = Object.values(tools).some(
        (t) => Object.keys(t).length > 0,
      );
      if (!newBrief && !newTools) return c.json(await svc().detail(a));
      return c.json(
        await askOwner(
          deps,
          a,
          [
            ...(newBrief ? ["Change what this agent does."] : []),
            ...(newTools ? ["Change the tool settings."] : []),
          ].join(" "),
          {
            ...(newBrief && { brief }),
            ...(newTools && { toolPolicy: tools }),
          },
        ),
        202,
      );
    }
    // Only defaultExecutionTarget: nothing to store, so no write and no audit row.
    if (Object.keys(patch).length === 0) return c.json(await svc().detail(a));
    const agent = await svc().update(a.agent, patch, actor(c));
    return c.json(await svc().detail({ ...a, agent }));
  });

  app.delete(`${BASE}/:id`, ...guard, async (c) => {
    const a = await accessTo(deps, c.req.param("id"), caller(c));
    requireRole(a, "owner");
    const agent = await svc().archive(a.agent, actor(c), (id) =>
      agents().turns.stop(id),
    );
    return c.json(await svc().detail({ ...a, agent }));
  });

  // AM9: the job and the notes; no routines, chat or requests, and the budget only for its owner. The client sends no body.
  app.post(`${BASE}/:id/duplicate`, ...guard, async (c) => {
    const { agent: a, role } = await liveAccess(
      deps,
      c.req.param("id"),
      caller(c),
    );
    const { agent } = await svc().create(
      {
        name: copyName(a.name),
        brief: a.brief,
        toolPolicy: a.tool_policy,
        monthlyBudgetMicros: role === "owner" ? a.monthly_budget_micros : null,
      },
      actor(c),
    );
    const notes = (await readMemory(deps.db, a.id))?.notes ?? "";
    if (notes !== "")
      // The agent exists: a 500 here would make the desktop say Duplicate failed.
      await writeMemory(
        deps,
        agent.id,
        {
          notes,
          expectedVersion: 0,
          updatedBy: caller(c),
          source: "duplicate",
        },
        actor(c),
      ).catch((e) =>
        deps.log(
          `error: agents duplicate memory ${agent.id} ${e instanceof Error ? e.name : "unknown"}`,
        ),
      );
    return c.json(await svc().detail(asOwner(agent)), 201);
  });

  // Sent after every create; the client ignores the answer, so nothing is stored.
  app.put(`${BASE}/:id/chat`, ...guard, async (c) => {
    const { agent: a } = await accessTo(deps, c.req.param("id"), caller(c));
    const body = await readBody(c, Chat);
    return c.json({
      chat: { agentId: a.id, ...body, updatedAt: iso(new Date(deps.now())) },
    });
  });

  // No skills and no shared logins keep that UI off.
  app.get(`${BASE}/:id/tools`, ...guard, async (c) => {
    const a = await accessTo(deps, c.req.param("id"), caller(c));
    return c.json(await catalogue(a.agent, a.userId));
  });

  const memoryAnswer = async (a: AgentAccess, written?: MemoryRow) => {
    const row = written ?? (await readMemory(deps.db, a.agent.id));
    const by = row?.updated_by;
    return memoryOf(row, a, by ? await personOf(deps.db, by) : null);
  };

  app.get(`${BASE}/:id/memory`, ...guard, async (c) =>
    c.json(
      await memoryAnswer(await accessTo(deps, c.req.param("id"), caller(c))),
    ),
  );

  app.put(`${BASE}/:id/memory`, ...guard, async (c) => {
    const a = await liveAccess(deps, c.req.param("id"), caller(c));
    requireRole(a, "owner", "manager");
    const body = await readBody(c, MemoryPut);
    const row = await writeMemory(
      deps,
      a.agent.id,
      { ...body, updatedBy: caller(c), source: "edit" },
      actor(c),
    );
    return c.json(await memoryAnswer(a, row));
  });

  // AM6: nothing in the client reaches this; the note is appended at once.
  app.post(`${BASE}/:id/memory/notes`, ...guard, async (c) => {
    const a = await liveAccess(deps, c.req.param("id"), caller(c));
    requireRole(a, "owner", "manager");
    const { note } = await readBody(c, MemoryNote);
    const row = await appendNote(
      deps,
      a.agent.id,
      note,
      { updatedBy: caller(c), source: "note" },
      actor(c),
    );
    return c.json(await memoryAnswer(a, row));
  });

  return app;
}
