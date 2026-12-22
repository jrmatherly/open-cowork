import { randomUUID } from "node:crypto";
import { z } from "zod";
import { orgDefaultModel } from "../automations/default-model.js";
import {
  instructionsOf,
  memberName,
  modelOf,
  scheduleChange,
  scheduleFields,
  underLimit,
} from "../automations/member-routes.js";
import { type Detail, detailOf } from "../automations/member-view.js";
import { type AutomationInput, Title } from "../automations/schema.js";
import type { Actor } from "../automations/service.js";
import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { withUserLock } from "../workspaces/lock.js";
import { liveAccess, runIsShared, type ShareRow } from "./shares.js";
import { type AgentRow, storable } from "./view.js";

const ROUTINE_DEADLINE_SECONDS = 900;

export const RoutineEdit = z
  .strictObject({
    name: Title.refine(storable).optional(),
    instructions: z.string().refine(storable).optional(),
    schedule: z.unknown().optional(),
    active: z.boolean().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, {
    message: "At least one field is required",
  });
export type RoutineEdit = z.infer<typeof RoutineEdit>;

const notFound = () => new HttpError(404, "not_found");
// biome-ignore lint/style/noNonNullAssertion: every caller sits behind agentsOn, which needs automations (S2).
export const automations = (deps: ServerDeps) => deps.automations!;

/** The routine as C1's detail, re-read after a write, with only what `share` lets its person see. */
export async function routineDetail(
  deps: ServerDeps,
  id: string,
  userId: string,
  share: ShareRow | null = null,
): Promise<Detail> {
  const { service, cluster } = automations(deps);
  const a = await service.owned(id, userId);
  const jobs = (await cluster.listJobs(a.id)).filter(
    (j) => share === null || runIsShared(share, j),
  );
  // biome-ignore lint/style/noNonNullAssertion: owned() returns only rows detailOf can show.
  const d = detailOf(a, jobs, deps.now())!;
  // It can name the owner's budget or model key.
  if (share !== null) d.automation.needsAttentionReason = null;
  return d;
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

/** The agent's own routine, or 404. */
export async function routineOf(
  deps: ServerDeps,
  agent: AgentRow,
  rid: string,
) {
  const a = await automations(deps).service.owned(rid, agent.user_id);
  if (a.agent_id !== agent.id) throw notFound();
  return a;
}
export type Routine = Awaited<ReturnType<typeof routineOf>>;

/** Changes one routine of the agent; 404 for any other, 409 automation_archived for an archived one. */
export async function updateRoutine(
  deps: ServerDeps,
  agent: AgentRow,
  rid: string,
  body: RoutineEdit,
  actor: Actor,
): Promise<void> {
  const a = await routineOf(deps, agent, rid);
  const patch: Partial<AutomationInput> = {};
  if (body.name !== undefined) patch.title = body.name;
  if (body.instructions !== undefined)
    patch.prompt = instructionsOf(body.instructions);
  if (body.schedule !== undefined)
    Object.assign(patch, scheduleChange(a, body.schedule));
  if (body.active !== undefined) patch.enabled = body.active;
  await automations(deps).service.update(a.id, patch, actor, {
    refuseArchived: true,
  });
}
