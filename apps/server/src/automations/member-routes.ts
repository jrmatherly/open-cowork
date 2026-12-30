import { randomUUID } from "node:crypto";
import type { V1Job } from "@kubernetes/client-node";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { agentById } from "../agents/agent-row.js";
import type { AppEnv, ServerDeps } from "../deps.js";
import {
  callerRunner,
  desktopAutomationsOn,
  requireOwnComputer,
} from "../desktop-automations/enabled.js";
import {
  cancelDesktopRun,
  latestOf,
  latestRuns,
  runById,
  runsOf,
  SEEN_MS,
} from "../desktop-automations/runs.js";
import { runOnComputer } from "../desktop-automations/schedule.js";
import {
  desktopRunEvents,
  desktopRunView,
} from "../desktop-automations/view.js";
import { listRunners, plainRef } from "../desktop-runners/registry.js";
import { clientIp } from "../http/client-ip.js";
import { HttpError, readBody } from "../http/errors.js";
import { isWorkspace, type Principal, requireUser } from "../http/principal.js";
import { OCW_DESKTOP_PROVIDER_ID, OCW_PROVIDER_ID } from "../models/offered.js";
import { withUserLock } from "../workspaces/lock.js";
import { automationsOn } from "./admin-routes.js";
import { orgDefaultModel } from "./default-model.js";
import { cronOf, scheduleOf } from "./member-schedule.js";
import {
  detailOf,
  jobsByAutomation,
  type MemberRow,
  type Run,
  revisionId,
  runOf,
} from "./member-view.js";
import {
  type AutomationInput,
  type AutomationRow,
  CLOUD_DEADLINE_SECONDS,
  DESKTOP_DEADLINE_SECONDS,
  issuesMessage,
  MAX_PROMPT_CHARS,
  Title,
} from "./schema.js";
import { type Actor, changed } from "./service.js";

type Automations = NonNullable<ServerDeps["automations"]>;
// biome-ignore lint/style/noNonNullAssertion: every caller sits behind automationsOn or agentsOn.
const on = (deps: ServerDeps): Automations => deps.automations!;

const MIN_RUNTIME_MS = 60_000;
const MAX_RUNTIME_MS = 7_200_000;
export const RESULT_SUMMARY_CHARS = 20_000;

// The client's model and action shapes (automations.ts), written by hand.
export const Model = z.object({
  providerId: z.string().trim().min(1).max(160),
  modelId: z.string().trim().min(1).max(160),
  variant: z.string().nullable().optional(),
});
const Agent = z.strictObject({
  kind: z.literal("agent"),
  instructions: z.string(),
  model: Model,
});
const Create = z.strictObject({
  name: Title,
  schedule: z.unknown(),
  action: z.unknown(),
});
/** The client's create for this computer (its legacyCreateAutomationSchema). */
const DesktopCreate = z.strictObject({
  name: Title,
  instructions: z.string(),
  schedule: z.unknown(),
  model: Model,
  workspaceId: z.string().trim().min(1).max(240).nullish(),
});
const Patch = z
  .strictObject({
    maximumRuntimeMs: z.int().optional(),
    name: Title.optional(),
    instructions: z.string().optional(),
    schedule: z.unknown().optional(),
    model: Model.optional(),
    action: z.unknown().optional(),
    executionTarget: z.enum(["desktop", "cloud"]).optional(),
    workspaceId: z.string().trim().min(1).max(240).nullish(),
  })
  .refine((b) => Object.keys(b).length > 0, {
    message: "At least one behavior-changing field is required",
  });

const refuse = (message: string) =>
  new HttpError(400, "invalid_request", message);

/** The `name` slug for a member's title: always matches AutomationInput's name pattern. */
export function memberName(title: string, suffix: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 31)
    .replace(/-+$/, "");
  return `${slug || "automation"}-${suffix}`;
}

/** Kubernetes names hold no `_`, so a run's id says which store it is in. */
const isDesktopRun = (id: string) => id.startsWith("drun_");
const otherTarget = (message: string) =>
  new HttpError(409, "other_target", message);
const noDesktop = () =>
  refuse("Desktop automations aren't available on this server.");

const notOurs = () => refuse("Choose one of your organization's models.");

/** Whether a model is of a provider the desktop has of its own. */
const foreign = (m: z.infer<typeof Model>) =>
  m.providerId !== "openwork-cloud" &&
  m.providerId !== OCW_PROVIDER_ID &&
  m.providerId !== OCW_DESKTOP_PROVIDER_ID;

/** D55: a member uses the organization's models on their computer too; an administrator may name any it has. */
async function desktopModel(
  deps: ServerDeps,
  p: Principal,
  m: z.infer<typeof Model>,
) {
  if (foreign(m) && !p.isAdmin) throw notOurs();
  return {
    model: foreign(m) ? m.modelId : await modelOf(deps, m),
    modelProvider: foreign(m) ? m.providerId : null,
    modelVariant: m.variant?.trim() || null,
  };
}

/** An agent action's instructions and model as our prompt and model string. */
async function agentOf(
  deps: ServerDeps,
  action: unknown,
): Promise<{ prompt: string; model: string }> {
  if ((action as { kind?: unknown } | null)?.kind === "saved_script")
    throw refuse("Saved-script automations aren't available on this server.");
  const r = Agent.safeParse(action);
  if (!r.success) throw refuse(issuesMessage(r.error, "action."));
  return {
    prompt: instructionsOf(r.data.instructions),
    model: await modelOf(deps, r.data.model),
  };
}

export function instructionsOf(text: string): string {
  if (text.length > MAX_PROMPT_CHARS)
    throw refuse("Instructions can be at most 16,000 characters.");
  // A blank prompt would hide the row from its owner (S13).
  if (text.trim() === "") throw refuse("Instructions can't be empty.");
  return text;
}

// D42: the cloud default model maps to the org default.
export function modelOf(
  deps: ServerDeps,
  m: z.infer<typeof Model>,
): Promise<string> {
  if (m.providerId === "openwork-cloud")
    return orgDefaultModel(deps, () => on(deps).service.offered());
  return Promise.resolve(`${m.providerId}/${m.modelId}`);
}

export function scheduleFields(schedule: unknown) {
  const s = cronOf(schedule);
  if (!s.ok) throw refuse(s.message);
  return { schedule: s.cron, timeZone: s.timeZone };
}

/** A PATCH's schedule fields, or none when it equals the stored one. */
export function scheduleChange(a: MemberRow, schedule: unknown) {
  const next = scheduleFields(schedule);
  // The editor sends the stored schedule back on every save; keep an admin's equivalent cron (`1-5`) as written.
  const stored = cronOf(scheduleOf(a.cron, a.tz));
  return stored.ok &&
    stored.cron === next.schedule &&
    stored.timeZone === next.timeZone
    ? {}
    : next;
}

/** D38: `fn` runs only while the owner has fewer live rows than the limit, and on create fewer than twice the limit in all. */
export function underLimit<T>(
  deps: ServerDeps,
  userId: string,
  action: "create" | "restore",
  fn: () => Promise<T>,
): Promise<T> {
  const limit = deps.config.automations?.limitPerUser ?? 0;
  // shortcut: a process-local lock, so two replicas could admit one automation over the limit; move to a session advisory lock if the server runs more than one replica.
  return withUserLock(`automation-create:${userId}`, async () => {
    // S13: hidden rows do not count; archived rows count only toward the total.
    const all = await on(deps).service.listOwned(userId);
    const live = all.filter((a) => a.archived_at === null).length;
    if (live >= limit)
      throw new HttpError(
        409,
        "automation_limit",
        limit === 0
          ? "Creating and restoring automations is turned off on this server."
          : `You have reached the limit of ${limit} automations. Archive one to ${action === "create" ? "create another" : "restore this one"}.`,
      );
    // A restore leaves the total unchanged, so only a create checks it.
    if (action === "create" && all.length >= 2 * limit)
      throw new HttpError(
        409,
        "automation_limit",
        `You have ${all.length - live} archived automations. Ask an administrator to delete some in the portal before you create another.`,
      );
    return fn();
  });
}

/** A run id is a Job name: found among the owner's own Jobs, then its row must be theirs and visible (D37, S13). */
export async function ownedRun(
  deps: ServerDeps,
  userId: string,
  jobName: string,
): Promise<{ a: MemberRow; job: V1Job; jobs: V1Job[] }> {
  const { service, cluster } = on(deps);
  const all = await cluster.listOwnerJobs(userId);
  const job = all.find((j) => j.metadata?.name === jobName);
  const id = job?.metadata?.labels?.["open-cowork.dev/automation-id"];
  if (job === undefined || id === undefined)
    throw new HttpError(404, "not_found");
  const a = await service.owned(id, userId);
  return { a, job, jobs: jobsByAutomation(all).get(a.id) ?? [] };
}

/** The body of GET /v1/automation-runs/:id. */
export async function receiptOf(
  deps: ServerDeps,
  a: MemberRow,
  job: V1Job,
  jobs: V1Job[],
) {
  // S10: the log tail; no log yet, or a Job gone since the list, gives null.
  const log = await on(deps)
    .service.runLog(a.id, job.metadata?.name ?? "")
    .catch((e: unknown) => {
      // The log tail is an extra on the receipt: a failed read leaves it null.
      if (!(e instanceof HttpError && e.status === 404))
        deps.log(
          `warn: automation run log ${e instanceof Error ? e.name : "error"}`,
        );
      return "";
    });
  // biome-ignore lint/style/noNonNullAssertion: owned() returns only rows detailOf can show.
  const d = detailOf(a, jobs, deps.now())!;
  return {
    run: {
      ...runOf(a, job),
      resultSummary: log.slice(-RESULT_SUMMARY_CHARS) || null,
    },
    automation: d.automation,
    revision: d.revision,
    events: [],
  };
}

/** S11: a routine whose agent was deleted is not brought back from the Automations page. */
async function agentLive(deps: ServerDeps, a: MemberRow): Promise<void> {
  if (a.agent_id === null) return;
  if ((await agentById(deps.db, a.agent_id))?.archived_at)
    throw new HttpError(
      409,
      "personal_agent_archived",
      "This routine's agent was deleted.",
    );
}

/** An agent's routine can be shown to everyone the agent is shared with, and a script on the pod's page holds a workspace bearer. */
function refuseInWorkspace(c: Context<AppEnv>, a: MemberRow): void {
  if (a.agent_id !== null && isWorkspace(c))
    // Not 403: the Automations page shows every 403 as "Sign in".
    throw new HttpError(
      409,
      "desktop_only",
      "Change an agent's routines in the OpenWork desktop app.",
    );
}

/** The Automations page of the desktop and the browser workspace (D37, D104): each route answers only for the caller's own rows. */
export function automationMemberRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // Per route, not on a prefix: requireUser's 401 would otherwise make every path under it count as served.
  const guard = [requireUser(deps), automationsOn(deps)] as const;
  const on = () => deps.automations as Automations;
  const principal = (c: Context<AppEnv>) => c.var.principal as Principal;
  const caller = (c: Context<AppEnv>) => principal(c).userId;
  const own = (c: Context<AppEnv>) => (a: AutomationRow) =>
    requireOwnComputer(deps, principal(c), a);
  const actor = (c: Context<AppEnv>): Actor => ({
    userId: caller(c),
    ip: clientIp(c, deps.config),
  });
  const notInCloud = () =>
    refuse(
      "Choose one of your organization's models to run this in the cloud.",
    );
  /** The model of a row that runs, or is about to run, in the cloud. */
  const cloudModel = (a: MemberRow, m: z.infer<typeof Model>) => {
    if (a.execution_target === "desktop" && foreign(m)) throw notInCloud();
    return modelOf(deps, m);
  };
  /** What a PATCH changes on a row that is, or becomes, the caller's own computer's. */
  const onComputer = async (
    c: Context<AppEnv>,
    a: MemberRow,
    body: z.infer<typeof Patch>,
  ): Promise<Partial<AutomationInput>> => {
    const p = principal(c);
    if (a.agent_id !== null)
      throw new HttpError(
        409,
        "cloud_only",
        "An agent's routine runs in the cloud.",
      );
    await requireOwnComputer(deps, p, a);
    if (p.via !== "desktop")
      throw refuse(
        "Open this automation in the OpenWork desktop app to run it on that computer.",
      );
    // What runs here is what this desktop shows, not what a browser workspace may have written since. The editor sends all of it.
    if (
      a.execution_target === "cloud" &&
      (body.instructions === undefined || body.schedule === undefined)
    )
      throw refuse(
        "Send the instructions and the schedule to run this on your computer.",
      );
    const runner = await callerRunner(deps, p);
    const { model, ...named } =
      body.model === undefined
        ? {
            model: a.model,
            modelProvider: a.model_provider,
            modelVariant: a.model_variant,
          }
        : await desktopModel(deps, p, body.model);
    // Kept from when the owner was an administrator.
    if (named.modelProvider !== null && !p.isAdmin) throw notOurs();
    return {
      model,
      placement: {
        target: "desktop",
        runnerRef: plainRef(deps, runner.runner_ref),
        workspaceId: body.workspaceId ?? a.workspace_id,
        ...named,
      },
    };
  };
  /** A desktop row has no Jobs, so it is not asked of the cluster and reads through its outage. */
  const jobsOf = (a: MemberRow) =>
    a.execution_target === "desktop" ? [] : on().cluster.listJobs(a.id);
  const detail = async (a: MemberRow) => {
    const run = latestOf(await runsOf(deps, a.id), deps.now());
    return detailOf(a, await jobsOf(a), deps.now(), {
      latest: run && desktopRunView(run),
      on: desktopAutomationsOn(deps),
    });
  };
  /** The caller's own row as the desktop's detail; after a write, a re-read. */
  const fresh = async (
    c: Context<AppEnv>,
    id: string,
    status: 200 | 201 = 200,
  ) => {
    return c.json(
      await detail(await on().service.owned(id, caller(c))),
      status,
    );
  };

  app.get("/v1/automations", ...guard, async (c) => {
    const { service, cluster } = on();
    const userId = caller(c);
    const rows = await service.listOwned(userId);
    const [jobs, runs] = await Promise.all([
      rows.some((a) => a.execution_target === "cloud")
        ? cluster.listOwnerJobs(userId)
        : [],
      latestRuns(deps, userId),
    ]);
    // Grouped by the caller's own row ids, so another owner's Job under a colliding label shows nowhere.
    const byId = jobsByAutomation(jobs);
    const now = deps.now();
    const items = rows.map((a) => {
      const run = runs.get(a.id);
      return detailOf(a, byId.get(a.id) ?? [], now, {
        latest: run && desktopRunView(run),
        on: desktopAutomationsOn(deps),
      });
    });
    return c.json({ items, nextCursor: null });
  });

  app.get("/v1/automations/:id", ...guard, (c) => fresh(c, c.req.param("id")));

  app.post("/v1/cloud-automations", ...guard, async (c) => {
    const { service } = on();
    const body = await readBody(c, Create);
    const userId = caller(c);
    const input: AutomationInput = {
      name: memberName(body.name, randomUUID().slice(0, 6)),
      title: body.name,
      ...scheduleFields(body.schedule),
      ...(await agentOf(deps, body.action)),
      enabled: true,
      activeDeadlineSeconds: CLOUD_DEADLINE_SECONDS,
      ownerUserId: userId,
    };
    const created = await underLimit(deps, userId, "create", () =>
      service.create(input, actor(c)),
    );
    return fresh(c, created.id, 201);
  });

  app.patch("/v1/automations/:id", ...guard, async (c) => {
    const { service } = on();
    const a = await service.owned(c.req.param("id"), caller(c));
    refuseInWorkspace(c, a);
    await agentLive(deps, a);
    const body = await readBody(c, Patch);
    const target = body.executionTarget ?? a.execution_target;
    if (
      target === "desktop"
        ? !desktopAutomationsOn(deps)
        : typeof body.workspaceId === "string"
    )
      throw noDesktop();
    const patch: Partial<AutomationInput> = {};
    if (body.name !== undefined) patch.title = body.name;
    if (body.instructions !== undefined)
      patch.prompt = instructionsOf(body.instructions);
    // The browser's editor sends the default on every save (see automation-runners), so it is no choice of a model.
    // It has no other way to replace a model that is no longer offered; the status can lag the offered list by a reconcile pass.
    if (
      body.model !== undefined &&
      !(
        isWorkspace(c) &&
        body.model.providerId === "openwork-cloud" &&
        a.model_provider === null &&
        (a.status !== "invalid_model" ||
          (await service.offered()).includes(a.model))
      ) &&
      target === "cloud"
    )
      patch.model = await cloudModel(a, body.model);
    if (body.action !== undefined) {
      if (target === "desktop")
        throw refuse("Send instructions and a model for this automation.");
      Object.assign(patch, await agentOf(deps, body.action));
    }
    if (body.schedule !== undefined)
      Object.assign(patch, scheduleChange(a, body.schedule));
    if (body.maximumRuntimeMs !== undefined) {
      if (body.maximumRuntimeMs < MIN_RUNTIME_MS)
        throw refuse("The runtime limit must be at least 60 seconds.");
      if (body.maximumRuntimeMs > MAX_RUNTIME_MS)
        throw refuse("The runtime limit can be at most 120 minutes.");
      patch.activeDeadlineSeconds = Math.ceil(body.maximumRuntimeMs / 1000);
    }
    if (target === "desktop")
      Object.assign(patch, await onComputer(c, a, body));
    else if (a.execution_target === "desktop") {
      if (a.model_provider !== null && patch.model === undefined)
        throw notInCloud();
      patch.placement = { target: "cloud" };
    }
    await service.update(a.id, patch, actor(c), {
      refuseArchived: true,
      check: async (cur) => {
        // The patch was made for the row as it was read. Written over another session's change, it could bring that text to this computer.
        if (
          cur.execution_target !== a.execution_target ||
          (target === "desktop" && revisionId(cur) !== revisionId(a))
        )
          throw changed();
        if (target === "desktop") await own(c)(cur);
      },
    });
    return fresh(c, a.id);
  });

  app.post("/v1/automations/:id/activate", ...guard, async (c) => {
    const { service } = on();
    const a = await service.owned(c.req.param("id"), caller(c));
    refuseInWorkspace(c, a);
    await agentLive(deps, a);
    await service.update(a.id, { enabled: true }, actor(c), {
      refuseArchived: true,
      check: own(c),
    });
    return fresh(c, a.id);
  });

  // S6: the client's Restore calls deactivate.
  app.post("/v1/automations/:id/deactivate", ...guard, async (c) => {
    const { service } = on();
    const a = await service.owned(c.req.param("id"), caller(c));
    // D38: a restored row counts toward the limit again.
    if (a.archived_at !== null) {
      refuseInWorkspace(c, a);
      const restore = async () => {
        await agentLive(deps, a);
        await underLimit(deps, caller(c), "restore", () =>
          service.restore(a.id, actor(c), { check: own(c) }),
        );
      };
      // Under the agent's lock, so its archive sweep cannot run between the check and the restore.
      if (a.agent_id === null) await restore();
      else await withUserLock(`agent:${a.agent_id}`, restore);
    }
    // Pausing a routine is always allowed, even one an agent archive failed to sweep.
    else await service.update(a.id, { enabled: false }, actor(c));
    return fresh(c, a.id);
  });

  // S6: a member's delete archives; only the portal removes a row.
  app.delete("/v1/automations/:id", ...guard, async (c) => {
    const { service } = on();
    const a = await service.owned(c.req.param("id"), caller(c));
    refuseInWorkspace(c, a);
    await service.archive(a.id, actor(c));
    return fresh(c, a.id);
  });

  app.post("/v1/automations/:id/run", ...guard, async (c) => {
    const { service } = on();
    const a = await service.owned(c.req.param("id"), caller(c));
    // The body is optional (runAutomationNowSchema).
    const body = await c.req.json().catch(() => null);
    const asked = body?.executionTarget;
    if (a.execution_target === "desktop") {
      if (asked === "cloud")
        throw otherTarget(
          "This automation runs on your computer. Move it to the cloud first.",
        );
      await own(c)(a);
      return c.json(
        { run: desktopRunView(await runOnComputer(deps, actor(c), a)) },
        202,
      );
    }
    if (asked === "desktop")
      throw desktopAutomationsOn(deps)
        ? otherTarget(
            "This automation runs in the cloud. Move it to your computer first.",
          )
        : noDesktop();
    const { job } = await service.runNow(a.id, actor(c), {
      refuseArchived: true,
      check: own(c),
    });
    return c.json({ run: runOf(a, job) }, 202);
  });

  app.get("/v1/automations/:id/runs", ...guard, async (c) => {
    const a = await on().service.owned(c.req.param("id"), caller(c));
    // As service.history: not started first, then newest first. A desktop run may never start, so it goes by when it was made.
    const key = (r: Run) =>
      r.executionTarget === "desktop"
        ? r.createdAt
        : (r.startedAt ?? Number.MAX_SAFE_INTEGER);
    const items = [
      ...(await jobsOf(a)).map((j) => runOf(a, j)),
      ...(await runsOf(deps, a.id)).map(desktopRunView),
    ].sort((x, y) => key(y) - key(x));
    return c.json({ items, nextCursor: null });
  });

  app.get("/v1/automation-runs/:id", ...guard, async (c) => {
    const id = c.req.param("id");
    if (isDesktopRun(id)) {
      const run = await runById(deps, id);
      const d = await detail(
        await on().service.owned(run.automation_id, caller(c)),
      );
      return c.json({
        run: desktopRunView(run),
        automation: d?.automation,
        revision: d?.revision,
        events: desktopRunEvents(run),
      });
    }
    const { a, job, jobs } = await ownedRun(deps, caller(c), c.req.param("id"));
    return c.json(await receiptOf(deps, a, job, jobs));
  });

  // S7: the fake removes the Job at once, so the answer is the Job as read before the delete.
  app.post("/v1/automation-runs/:id/cancel", ...guard, async (c) => {
    const id = c.req.param("id");
    if (isDesktopRun(id))
      return c.json({
        run: desktopRunView(await cancelDesktopRun(deps, actor(c), id)),
      });
    const { a, job } = await ownedRun(deps, caller(c), c.req.param("id"));
    const r = await on().service.cancelRun(
      a.id,
      job.metadata?.name ?? "",
      actor(c),
    );
    const read = r.cancelled
      ? {
          ...r.job,
          metadata: {
            ...r.job.metadata,
            deletionTimestamp:
              r.job.metadata?.deletionTimestamp ?? new Date(deps.now()),
          },
        }
      : r.job;
    return c.json({ run: runOf(a, read) });
  });

  // A desktop with no computer connected gets a hint in its editor. On this 404 it shows none.
  app.get("/v1/automation-runners/presence", ...guard, async (c) => {
    if (!desktopAutomationsOn(deps)) throw new HttpError(404, "not_found");
    const [latest] = await listRunners(deps, caller(c));
    const seen = latest?.last_seen_at.getTime() ?? null;
    return c.json({
      connected: seen !== null && seen >= deps.now() - SEEN_MS,
      lastSeenAt: seen,
    });
  });

  // The browser lists no models: `headless` without `cloudComputer` leaves its editor and proposal card one choice, the cloud default model.
  // A desktop keeps its model choice, so it gets `cloudComputer` and no runtime; with neither, the card would create a desktop automation instead.
  app.get("/v1/automation-runners", ...guard, (c) =>
    c.json({
      items: [
        {
          kind: "cloud",
          available: true,
          runtime: isWorkspace(c) ? "headless" : null,
          cloudComputer: !isWorkspace(c),
        },
      ],
    }),
  );

  // The client falls back to this create when it gets no runner answer.
  app.post("/v1/automations", ...guard, async (c) => {
    const p = principal(c);
    if (!desktopAutomationsOn(deps) || p.via !== "desktop")
      throw new HttpError(
        409,
        "automation_desktop_disabled",
        "Desktop automations aren't available on this server. Reload, then create it as a cloud automation.",
      );
    const body = await readBody(c, DesktopCreate);
    const runner = await callerRunner(deps, p);
    const { model, ...named } = await desktopModel(deps, p, body.model);
    const created = await underLimit(deps, p.userId, "create", async () =>
      on().service.create(
        {
          name: memberName(body.name, randomUUID().slice(0, 6)),
          title: body.name,
          ...scheduleFields(body.schedule),
          prompt: instructionsOf(body.instructions),
          model,
          enabled: true,
          activeDeadlineSeconds: DESKTOP_DEADLINE_SECONDS,
          ownerUserId: p.userId,
          placement: {
            target: "desktop",
            runnerRef: plainRef(deps, runner.runner_ref),
            workspaceId: body.workspaceId ?? null,
            ...named,
          },
        },
        actor(c),
      ),
    );
    return fresh(c, created.id, 201);
  });

  app.get("/v1/shared-automations", ...guard, (c) =>
    c.json({ items: [], nextCursor: null }),
  );

  app.get("/v1/automations/:id/sharing", ...guard, async (c) => {
    await on().service.owned(c.req.param("id"), caller(c));
    return c.json({ orgWide: false, memberIds: [], teamIds: [] });
  });

  // S5: the client's sharing code names this 404 code.
  const noSharing = () => {
    throw new HttpError(
      404,
      "feature_disabled",
      "Sharing automations isn't available on this server.",
    );
  };
  app.put("/v1/automations/:id/sharing", ...guard, noSharing);
  app.post("/v1/shared-automations/:id/copy", ...guard, noSharing);

  return app;
}
