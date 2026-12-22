import { randomUUID } from "node:crypto";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { orgDefaultModel } from "../automations/default-model.js";
import {
  instructionsOf,
  Model,
  ownedRun,
  RESULT_SUMMARY_CHARS,
  receiptOf,
  scheduleChange,
  scheduleFields,
} from "../automations/member-routes.js";
import { scheduleOf } from "../automations/member-schedule.js";
import { type Run as RunOut, runOf } from "../automations/member-view.js";
import {
  AutomationInput,
  issuesMessage,
  Title,
} from "../automations/schema.js";
import { type Actor, LOG_BYTES, runView } from "../automations/service.js";
import type { AppEnv, ServerDeps } from "../deps.js";
import { clientIp } from "../http/client-ip.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireUser } from "../http/principal.js";
import { askOwner } from "./requests.js";
import { agentsOn } from "./routes.js";
import {
  automations,
  createRoutine,
  type Routine,
  RoutineEdit,
  routineDetail,
  routineOf,
  updateRoutine,
} from "./routines.js";
import { accessTo, liveAccess, requireRole, runIsShared } from "./shares.js";
import { agentRevisionId, type Change, storable } from "./view.js";

/** D43: agent turns and automation runs share the namespace's three run slots. */
const RUN_SLOTS = 3;
const MAX_CACHED_RESULTS = 500;

// The client's routine shapes (personal-agents.ts), parsed here with C1's limits.
const Create = z.strictObject({
  name: Title.refine(storable),
  instructions: z.string().refine(storable),
  schedule: z.unknown(),
  model: Model.optional(),
  executionTarget: z.literal("cloud").optional(),
});
const When = AutomationInput.pick({ schedule: true, timeZone: true });
const Run = z.strictObject({ routineId: z.string().optional() });
const Limit = z.coerce.number().int().min(1).max(100).default(10);

const refuse = (message: string) =>
  new HttpError(400, "invalid_request", message);
const notFound = () => new HttpError(404, "not_found");
/** A schedule as the client reads it back, or the 400 that saving it would give. */
function askedSchedule(schedule: unknown) {
  const s = When.safeParse(scheduleFields(schedule));
  if (!s.success) throw refuse(issuesMessage(s.error));
  // biome-ignore lint/style/noNonNullAssertion: scheduleOf reads every cron scheduleFields writes.
  return scheduleOf(s.data.schedule, s.data.timeZone)!;
}

/** What the edit would change, checked as saving it would be; null when that is nothing. */
function routineChange(a: Routine, body: RoutineEdit): Change | null {
  const { name, instructions, schedule, active } = body;
  const change = {
    ...(name !== undefined && name !== (a.title ?? a.name) && { name }),
    ...(instructions !== undefined &&
      instructionsOf(instructions) !== a.prompt && { instructions }),
    ...(schedule !== undefined &&
      Object.keys(scheduleChange(a, schedule)).length > 0 && {
        schedule: askedSchedule(schedule),
      }),
    ...(active !== undefined && active !== a.enabled && { active }),
  };
  return Object.keys(change).length === 0
    ? null
    : { routineId: a.id, ...change };
}

/** An agent's routines, run now, and its runs. Each route checks the caller's role and serves only that agent's routines. */
export function agentRoutineRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // Per route, not on a prefix: requireUser's 401 would otherwise make every path under it count as served.
  const guard = [requireUser(deps), agentsOn(deps)] as const;
  const caller = (c: Context<AppEnv>) => (c.var.principal as Principal).userId;
  const actor = (c: Context<AppEnv>): Actor => ({
    userId: caller(c),
    ip: clientIp(c, deps.config),
  });
  const BASE = "/v1/personal-agents/:id";

  /** Result text by Job name: a finished log never changes, and the client polls the list. */
  const results = new Map<string, string>();
  const resultOf = async (jobName: string): Promise<string | null> => {
    const cached = results.get(jobName);
    if (cached !== undefined) return cached;
    const log = await automations(deps)
      .cluster.readLog(jobName, LOG_BYTES)
      .catch((e: unknown) => {
        deps.log(
          `warn: agents run log ${e instanceof Error ? e.name : "error"}`,
        );
        return "";
      });
    const text = log.slice(-RESULT_SUMMARY_CHARS);
    if (text === "") return null;
    results.set(jobName, text);
    if (results.size > MAX_CACHED_RESULTS)
      results.delete(results.keys().next().value as string);
    return text;
  };

  app.post(`${BASE}/routines`, ...guard, async (c) => {
    const access = await liveAccess(deps, c.req.param("id"), caller(c));
    requireRole(access, "owner", "manager");
    const { agent } = access;
    const body = await readBody(c, Create);
    if (access.role === "manager") {
      // The request has no field for it, so the owner would approve a model they never saw.
      if (body.model !== undefined)
        throw refuse("Only this agent's owner can choose a routine's model.");
      const newRoutine = {
        name: body.name,
        instructions: instructionsOf(body.instructions),
        schedule: askedSchedule(body.schedule),
      };
      return c.json(
        await askOwner(deps, access, `Add the routine "${body.name}".`, {
          newRoutine,
        }),
        202,
      );
    }
    return c.json(await createRoutine(deps, agent, body, actor(c)), 201);
  });

  app.patch(`${BASE}/routines/:rid`, ...guard, async (c) => {
    const access = await liveAccess(deps, c.req.param("id"), caller(c));
    requireRole(access, "owner", "manager");
    const { agent } = access;
    const rid = c.req.param("rid");
    const body = await readBody(c, RoutineEdit);
    if (access.role === "manager") {
      const a = await routineOf(deps, agent, rid);
      if (a.archived_at !== null) throw notFound();
      const change = routineChange(a, body);
      if (change !== null)
        return c.json(
          await askOwner(
            deps,
            access,
            `Change the routine "${a.title ?? a.name}".`,
            change,
          ),
          202,
        );
    } else await updateRoutine(deps, agent, rid, body, actor(c));
    return c.json(await routineDetail(deps, rid, agent.user_id, access.share));
  });

  app.post(`${BASE}/run`, ...guard, async (c) => {
    const access = await liveAccess(deps, c.req.param("id"), caller(c));
    const { agent, share } = access;
    // The body is optional (runPersonalAgentNowSchema).
    const raw = await c.req.json().catch(() => ({}));
    const body = Run.safeParse(raw ?? {});
    if (!body.success) throw refuse(issuesMessage(body.error));
    const { service, cluster } = automations(deps);
    let a: Routine;
    if (body.data.routineId !== undefined)
      a = await routineOf(deps, agent, body.data.routineId);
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
    let run: RunOut;
    if (share === null) {
      const { job } = await service.runNow(a.id, actor(c), {
        refuseArchived: true,
      });
      run = runOf(a, job);
    } else {
      if (a.archived_at !== null) throw notFound();
      // The model every turn uses, whatever the routine's own is.
      const modelId = await orgDefaultModel(deps, () => service.offered());
      // biome-ignore lint/style/noNonNullAssertion: the guard has checked it.
      const { turn } = await deps.agents!.turns.send(access, {
        clientMessageId: `run-${randomUUID()}`,
        message: `Run "${a.title ?? a.name}" now.`,
        routineId: a.id,
      });
      const notStarted = {
        metadata: { name: turn.id, creationTimestamp: turn.created_at },
      };
      run = { ...runOf(a, notStarted), trigger: "manual", modelId };
    }
    return c.json(
      {
        run,
        routine: await routineDetail(deps, a.id, agent.user_id, share),
        agentRevision: {
          // The digest covers the owner's budget, so nobody else's id may.
          id: agentRevisionId(
            share === null ? agent : { ...agent, monthly_budget_micros: null },
          ),
          version: 1,
        },
      },
      202,
    );
  });

  app.get(`${BASE}/runs`, ...guard, async (c) => {
    const { agent, share } = await accessTo(deps, c.req.param("id"), caller(c));
    const limit = Limit.safeParse(c.req.query("limit"));
    if (!limit.success) throw refuse("limit must be 1 to 100.");
    const { service, cluster } = automations(deps);
    // Together is safe: the Job list is by the owner's label and kept only under this agent's routine ids.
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
        return r === undefined || (share !== null && !runIsShared(share, j))
          ? []
          : [runOf(r, j)];
      })
      .sort((x, y) => y.createdAt - x.createdAt)
      .slice(0, limit.data);
    if (share === null) return c.json({ items });
    // They cannot open a run, so the list carries its text; a failed run's output stays with the owner.
    const withText = items.map(async (run) =>
      run.status === "succeeded"
        ? { ...run, resultSummary: await resultOf(run.id) }
        : run,
    );
    return c.json({ items: await Promise.all(withText) });
  });

  app.get(`${BASE}/runs/:runId`, ...guard, async (c) => {
    const { agent, share } = await accessTo(deps, c.req.param("id"), caller(c));
    // The receipt holds the raw log; their list has what they may read.
    if (share !== null) throw notFound();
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
