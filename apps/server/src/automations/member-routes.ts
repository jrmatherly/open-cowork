import { randomUUID } from "node:crypto";
import type { V1Job } from "@kubernetes/client-node";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv, ServerDeps } from "../deps.js";
import { clientIp } from "../http/client-ip.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireUser } from "../http/principal.js";
import { withUserLock } from "../workspaces/lock.js";
import { automationsOn } from "./admin-routes.js";
import { cronOf, scheduleOf } from "./member-schedule.js";
import {
  detailOf,
  jobsByAutomation,
  type MemberRow,
  runOf,
} from "./member-view.js";
import {
  type AutomationInput,
  issuesMessage,
  MAX_PROMPT_CHARS,
  Title,
} from "./schema.js";
import type { Actor } from "./service.js";

const MIN_RUNTIME_MS = 60_000;
const MAX_RUNTIME_MS = 7_200_000;
const CREATE_DEADLINE_SECONDS = 900;
const RESULT_SUMMARY_CHARS = 20_000;

// The client's model and action shapes (automations.ts), parsed here: the contract package is a dev dependency.
const Model = z.object({
  providerId: z.string().min(1),
  modelId: z.string().min(1),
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
const Patch = z
  .strictObject({
    maximumRuntimeMs: z.int().optional(),
    name: Title.optional(),
    instructions: z.string().optional(),
    schedule: z.unknown().optional(),
    model: Model.optional(),
    action: z.unknown().optional(),
    executionTarget: z.enum(["desktop", "cloud"]).optional(),
    workspaceId: z.string().nullable().optional(),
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

/** An agent action's instructions and model as our prompt and model string. */
function agentOf(action: unknown): { prompt: string; model: string } {
  if ((action as { kind?: unknown } | null)?.kind === "saved_script")
    throw refuse("Saved-script automations aren't available on this server.");
  const r = Agent.safeParse(action);
  if (!r.success) throw refuse(issuesMessage(r.error, "action."));
  return {
    prompt: instructionsOf(r.data.instructions),
    model: modelOf(r.data.model),
  };
}

function instructionsOf(text: string): string {
  if (text.length > MAX_PROMPT_CHARS)
    throw refuse("Instructions can be at most 16,000 characters.");
  // A blank prompt would hide the row from its owner (S13).
  if (text.trim() === "") throw refuse("Instructions can't be empty.");
  return text;
}

// S9: the editor forces the cloud default model when it believes the runner is headless.
function modelOf(m: z.infer<typeof Model>): string {
  if (m.providerId === "openwork-cloud")
    throw refuse("Pick a model for this automation.");
  return `${m.providerId}/${m.modelId}`;
}

function scheduleFields(schedule: unknown) {
  const s = cronOf(schedule);
  if (!s.ok) throw refuse(s.message);
  return { schedule: s.cron, timeZone: s.timeZone };
}

/** The desktop's Automations page (D37): each route answers only for the caller's own rows. */
export function automationMemberRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // Per route, not on a prefix: requireUser's 401 would otherwise make every path under it count as served.
  const guard = [requireUser(deps), automationsOn(deps)] as const;
  // biome-ignore lint/style/noNonNullAssertion: the guard has checked it.
  const on = () => deps.automations!;
  const caller = (c: Context<AppEnv>) => (c.var.principal as Principal).userId;
  const actor = (c: Context<AppEnv>): Actor => ({
    userId: caller(c),
    ip: clientIp(c, deps.config),
  });
  /** D38: `fn` runs only while the caller has fewer live rows than the limit, and on create fewer than twice the limit in all. */
  const underLimit = <T>(
    userId: string,
    action: "create" | "restore",
    fn: () => Promise<T>,
  ) => {
    const limit = deps.config.automations?.limitPerUser ?? 0;
    // shortcut: a process-local lock, so two replicas could admit one automation over the limit; move to a session advisory lock if the server runs more than one replica.
    return withUserLock(`automation-create:${userId}`, async () => {
      // S13: hidden rows do not count; archived rows count only toward the total.
      const all = await on().service.listOwned(userId);
      const live = all.filter((a) => a.archived_at === null).length;
      if (live >= limit)
        throw new HttpError(
          409,
          "automation_limit",
          limit === 0
            ? "Automations from the desktop are turned off on this server."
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
  };
  /** A run id is a Job name: found among the caller's own Jobs, then its row must be theirs and visible (D37, S13). */
  const ownedRun = async (
    c: Context<AppEnv>,
  ): Promise<{ a: MemberRow; job: V1Job; jobs: V1Job[] }> => {
    const { service, cluster } = on();
    const userId = caller(c);
    const name = c.req.param("id");
    const all = await cluster.listOwnerJobs(userId);
    const job = all.find((j) => j.metadata?.name === name);
    const id = job?.metadata?.labels?.["open-cowork.dev/automation-id"];
    if (job === undefined || id === undefined)
      throw new HttpError(404, "not_found");
    const a = await service.owned(id, userId);
    return { a, job, jobs: jobsByAutomation(all).get(a.id) ?? [] };
  };
  /** The caller's own row as the desktop's detail; after a write, a re-read. */
  const fresh = async (
    c: Context<AppEnv>,
    id: string,
    status: 200 | 201 = 200,
  ) => {
    const a = await on().service.owned(id, caller(c));
    return c.json(
      detailOf(a, await on().cluster.listJobs(a.id), deps.now()),
      status,
    );
  };

  app.get("/v1/automations", ...guard, async (c) => {
    const { service, cluster } = on();
    const userId = caller(c);
    // Together is safe: the Job list is by the caller's own label and kept only under the caller's row ids.
    const [rows, jobs] = await Promise.all([
      service.listOwned(userId),
      cluster.listOwnerJobs(userId),
    ]);
    // Grouped by the caller's own row ids, so another owner's Job under a colliding label shows nowhere.
    const byId = jobsByAutomation(jobs);
    const now = deps.now();
    const items = rows.map((a) => detailOf(a, byId.get(a.id) ?? [], now));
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
      ...agentOf(body.action),
      enabled: true,
      activeDeadlineSeconds: CREATE_DEADLINE_SECONDS,
      ownerUserId: userId,
    };
    const created = await underLimit(userId, "create", () =>
      service.create(input, actor(c)),
    );
    return fresh(c, created.id, 201);
  });

  app.patch("/v1/automations/:id", ...guard, async (c) => {
    const { service } = on();
    const a = await service.owned(c.req.param("id"), caller(c));
    const body = await readBody(c, Patch);
    if (
      body.executionTarget === "desktop" ||
      typeof body.workspaceId === "string"
    )
      throw refuse("Desktop automations aren't available on this server.");
    const patch: Partial<AutomationInput> = {};
    if (body.name !== undefined) patch.title = body.name;
    if (body.instructions !== undefined)
      patch.prompt = instructionsOf(body.instructions);
    if (body.model !== undefined) patch.model = modelOf(body.model);
    if (body.action !== undefined) Object.assign(patch, agentOf(body.action));
    if (body.schedule !== undefined) {
      const next = scheduleFields(body.schedule);
      // The editor sends the stored schedule back on every save; keep an admin's equivalent cron (`1-5`) as written.
      const stored = cronOf(scheduleOf(a.cron, a.tz));
      if (
        !stored.ok ||
        stored.cron !== next.schedule ||
        stored.timeZone !== next.timeZone
      )
        Object.assign(patch, next);
    }
    if (body.maximumRuntimeMs !== undefined) {
      if (body.maximumRuntimeMs < MIN_RUNTIME_MS)
        throw refuse("The runtime limit must be at least 60 seconds.");
      if (body.maximumRuntimeMs > MAX_RUNTIME_MS)
        throw refuse("The runtime limit can be at most 120 minutes.");
      patch.activeDeadlineSeconds = Math.ceil(body.maximumRuntimeMs / 1000);
    }
    await service.update(a.id, patch, actor(c), { refuseArchived: true });
    return fresh(c, a.id);
  });

  app.post("/v1/automations/:id/activate", ...guard, async (c) => {
    const { service } = on();
    const a = await service.owned(c.req.param("id"), caller(c));
    await service.update(a.id, { enabled: true }, actor(c), {
      refuseArchived: true,
    });
    return fresh(c, a.id);
  });

  // S6: the desktop's Restore calls deactivate.
  app.post("/v1/automations/:id/deactivate", ...guard, async (c) => {
    const { service } = on();
    const a = await service.owned(c.req.param("id"), caller(c));
    // D38: a restored row counts toward the limit again.
    if (a.archived_at !== null)
      await underLimit(caller(c), "restore", () =>
        service.restore(a.id, actor(c)),
      );
    else await service.update(a.id, { enabled: false }, actor(c));
    return fresh(c, a.id);
  });

  // S6: a member's delete archives; only the portal removes a row.
  app.delete("/v1/automations/:id", ...guard, async (c) => {
    const { service } = on();
    const a = await service.owned(c.req.param("id"), caller(c));
    await service.archive(a.id, actor(c));
    return fresh(c, a.id);
  });

  app.post("/v1/automations/:id/run", ...guard, async (c) => {
    const { service } = on();
    const a = await service.owned(c.req.param("id"), caller(c));
    // The body is optional (runAutomationNowSchema).
    const body = await c.req.json().catch(() => null);
    if (body?.executionTarget === "desktop")
      throw refuse("Desktop automations aren't available on this server.");
    const { job } = await service.runNow(a.id, actor(c), {
      refuseArchived: true,
    });
    return c.json({ run: runOf(a, job) }, 202);
  });

  app.get("/v1/automations/:id/runs", ...guard, async (c) => {
    const { service, cluster } = on();
    const a = await service.owned(c.req.param("id"), caller(c));
    // As service.history: not started first, then newest first.
    const key = (r: { startedAt: number | null }) =>
      r.startedAt ?? Number.MAX_SAFE_INTEGER;
    const items = (await cluster.listJobs(a.id))
      .map((j) => runOf(a, j))
      .sort((x, y) => key(y) - key(x));
    return c.json({ items, nextCursor: null });
  });

  app.get("/v1/automation-runs/:id", ...guard, async (c) => {
    const { a, job, jobs } = await ownedRun(c);
    // S10: the log tail; no log yet, or a Job gone since the list, gives null.
    const log = await on()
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
    return c.json({
      run: {
        ...runOf(a, job),
        resultSummary: log.slice(-RESULT_SUMMARY_CHARS) || null,
      },
      automation: d.automation,
      revision: d.revision,
      events: [],
    });
  });

  // S7: the fake removes the Job at once, so the answer is the Job as read before the delete.
  app.post("/v1/automation-runs/:id/cancel", ...guard, async (c) => {
    const { a, job } = await ownedRun(c);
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

  // S9: `runtime: "headless"` would make the editor force the cloud default model.
  // cloudComputer gives the agent's proposal card its one cloud choice; without it the card creates a desktop automation, which is refused.
  app.get("/v1/automation-runners", ...guard, (c) =>
    c.json({
      items: [
        { kind: "cloud", available: true, runtime: null, cloudComputer: true },
      ],
    }),
  );

  // The desktop falls back to this create when it gets no runner answer.
  app.post("/v1/automations", ...guard, () => {
    throw new HttpError(
      409,
      "automation_desktop_disabled",
      "Desktop automations aren't available on this server. Reload, then create it as a cloud automation.",
    );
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
