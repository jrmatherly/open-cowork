import { randomUUID } from "node:crypto";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { orgDefaultModel } from "../automations/default-model.js";
import {
  instructionsOf,
  Model,
  memberName,
  modelOf,
  ownedRun,
  receiptOf,
  scheduleChange,
  scheduleFields,
  underLimit,
} from "../automations/member-routes.js";
import { type Detail, detailOf, runOf } from "../automations/member-view.js";
import {
  type AutomationInput,
  issuesMessage,
  Title,
} from "../automations/schema.js";
import { type Actor, runView } from "../automations/service.js";
import type { AppEnv, ServerDeps } from "../deps.js";
import { clientIp } from "../http/client-ip.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireUser } from "../http/principal.js";
import { withUserLock } from "../workspaces/lock.js";
import { agentsOn } from "./routes.js";
import { accessTo, liveAccess, requireRole } from "./shares.js";
import { type AgentRow, agentRevisionId } from "./view.js";

const ROUTINE_DEADLINE_SECONDS = 900;
/** D43: agent turns and automation runs share the namespace's three run slots. */
const RUN_SLOTS = 3;

// The client's routine shapes (personal-agents.ts), parsed here with C1's limits.
const Create = z.strictObject({
  name: Title,
  instructions: z.string(),
  schedule: z.unknown(),
  model: Model.optional(),
  executionTarget: z.literal("cloud").optional(),
});
const Patch = z
  .strictObject({
    name: Title.optional(),
    instructions: z.string().optional(),
    schedule: z.unknown().optional(),
    active: z.boolean().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, {
    message: "At least one field is required",
  });
const Run = z.strictObject({ routineId: z.string().optional() });
const Limit = z.coerce.number().int().min(1).max(100).default(10);

const refuse = (message: string) =>
  new HttpError(400, "invalid_request", message);
const notFound = () => new HttpError(404, "not_found");
// biome-ignore lint/style/noNonNullAssertion: every caller sits behind agentsOn, which needs automations (S2).
const automations = (deps: ServerDeps) => deps.automations!;

/** The routine as C1's detail, re-read after a write. */
async function routineDetail(
  deps: ServerDeps,
  id: string,
  userId: string,
): Promise<Detail> {
  const { service, cluster } = automations(deps);
  const a = await service.owned(id, userId);
  // biome-ignore lint/style/noNonNullAssertion: owned() returns only rows detailOf can show.
  return detailOf(a, await cluster.listJobs(a.id), deps.now())!;
}

/** One routine for an agent, through C1's service, limits and D42. Task 8's approval calls it too. */
export async function createRoutine(
  deps: ServerDeps,
  agent: AgentRow,
  input: {
    name: string;
    instructions: string;
    schedule: unknown;
    model?: { providerId: string; modelId: string };
  },
  actor: Actor,
): Promise<Detail> {
  const { service } = automations(deps);
  const userId = agent.user_id;
  const v: AutomationInput = {
    name: memberName(input.name, randomUUID().slice(0, 6)),
    title: input.name,
    ...scheduleFields(input.schedule),
    prompt: instructionsOf(input.instructions),
    model:
      input.model === undefined
        ? await orgDefaultModel(deps, () => service.offered())
        : await modelOf(deps, input.model),
    enabled: true,
    activeDeadlineSeconds: ROUTINE_DEADLINE_SECONDS,
    ownerUserId: userId,
    agentId: agent.id,
  };
  // Under the agent's lock, as archive is: a routine created after archive's sweep would outlive its agent.
  const created = await withUserLock(`agent:${agent.id}`, async () => {
    await liveAccess(deps, agent.id, userId);
    return underLimit(deps, userId, "create", () => service.create(v, actor));
  });
  return routineDetail(deps, created.id, userId);
}

/** An agent's routines, run now, and its runs (D37: only for the agent's owner, and the routine is that agent's). */
export function agentRoutineRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // Per route, not on a prefix: requireUser's 401 would otherwise make every path under it count as served.
  const guard = [requireUser(deps), agentsOn(deps)] as const;
  const caller = (c: Context<AppEnv>) => (c.var.principal as Principal).userId;
  const actor = (c: Context<AppEnv>): Actor => ({
    userId: caller(c),
    ip: clientIp(c, deps.config),
  });
  /** The agent's own routine, or 404. */
  const routineOf = async (agent: AgentRow, rid: string) => {
    const a = await automations(deps).service.owned(rid, agent.user_id);
    if (a.agent_id !== agent.id) throw notFound();
    return a;
  };
  const BASE = "/v1/personal-agents/:id";

  app.post(`${BASE}/routines`, ...guard, async (c) => {
    const access = await liveAccess(deps, c.req.param("id"), caller(c));
    requireRole(access, "owner");
    const { agent } = access;
    const body = await readBody(c, Create);
    return c.json(await createRoutine(deps, agent, body, actor(c)), 201);
  });

  app.patch(`${BASE}/routines/:rid`, ...guard, async (c) => {
    const access = await liveAccess(deps, c.req.param("id"), caller(c));
    requireRole(access, "owner");
    const { agent } = access;
    const a = await routineOf(agent, c.req.param("rid"));
    const body = await readBody(c, Patch);
    const patch: Partial<AutomationInput> = {};
    if (body.name !== undefined) patch.title = body.name;
    if (body.instructions !== undefined)
      patch.prompt = instructionsOf(body.instructions);
    if (body.schedule !== undefined)
      Object.assign(patch, scheduleChange(a, body.schedule));
    if (body.active !== undefined) patch.enabled = body.active;
    await automations(deps).service.update(a.id, patch, actor(c), {
      refuseArchived: true,
    });
    return c.json(await routineDetail(deps, a.id, agent.user_id));
  });

  app.post(`${BASE}/run`, ...guard, async (c) => {
    const access = await liveAccess(deps, c.req.param("id"), caller(c));
    requireRole(access, "owner");
    const { agent } = access;
    // The body is optional (runPersonalAgentNowSchema).
    const raw = await c.req.json().catch(() => ({}));
    const body = Run.safeParse(raw ?? {});
    if (!body.success) throw refuse(issuesMessage(body.error));
    const { service, cluster } = automations(deps);
    let a: Awaited<ReturnType<typeof routineOf>>;
    if (body.data.routineId !== undefined)
      a = await routineOf(agent, body.data.routineId);
    else {
      const mine = (await service.listOwned(agent.user_id)).filter(
        (r) => r.agent_id === agent.id && r.archived_at === null,
      );
      if (mine.length === 0) throw refuse("This agent has no routine to run.");
      if (mine.length > 1) throw refuse("Say which routine to run.");
      // biome-ignore lint/style/noNonNullAssertion: exactly one.
      a = mine[0]!;
    }
    const busy = (await cluster.listManagedJobs()).filter(
      (j) => runView(j).status === "running",
    ).length;
    if (busy >= RUN_SLOTS)
      throw new HttpError(
        409,
        "personal_agent_run_queue_full",
        "All run slots are busy. Try again in a few minutes.",
      );
    const { job } = await service.runNow(a.id, actor(c), {
      refuseArchived: true,
    });
    return c.json(
      {
        run: runOf(a, job),
        routine: await routineDetail(deps, a.id, agent.user_id),
        agentRevision: { id: agentRevisionId(agent), version: 1 },
      },
      202,
    );
  });

  app.get(`${BASE}/runs`, ...guard, async (c) => {
    const access = await accessTo(deps, c.req.param("id"), caller(c));
    requireRole(access, "owner");
    const { agent } = access;
    const limit = Limit.safeParse(c.req.query("limit"));
    if (!limit.success) throw refuse("limit must be 1 to 100.");
    const { service, cluster } = automations(deps);
    // Together is safe: the Job list is by the caller's own label and kept only under this agent's routine ids.
    const [rows, jobs] = await Promise.all([
      service.listOwned(agent.user_id),
      cluster.listOwnerJobs(agent.user_id),
    ]);
    const routines = new Map(
      rows.filter((r) => r.agent_id === agent.id).map((r) => [r.id, r]),
    );
    const items = jobs
      .flatMap((j) => {
        const r = routines.get(
          j.metadata?.labels?.["open-cowork.dev/automation-id"] ?? "",
        );
        return r === undefined ? [] : [runOf(r, j)];
      })
      .sort((x, y) => y.createdAt - x.createdAt)
      .slice(0, limit.data);
    return c.json({ items });
  });

  app.get(`${BASE}/runs/:runId`, ...guard, async (c) => {
    const access = await accessTo(deps, c.req.param("id"), caller(c));
    requireRole(access, "owner");
    const { agent } = access;
    const { a, job, jobs } = await ownedRun(
      deps,
      agent.user_id,
      c.req.param("runId"),
    );
    if (a.agent_id !== agent.id) throw notFound();
    return c.json(await receiptOf(deps, a, job, jobs));
  });

  return app;
}
