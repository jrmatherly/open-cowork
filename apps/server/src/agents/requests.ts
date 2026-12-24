import { isDeepStrictEqual } from "node:util";
import type { Db } from "@open-cowork/core";
import { z } from "zod";
import { auditedWrite } from "../admin/audit-write.js";
import { cronOf, scheduleOf } from "../automations/member-schedule.js";
import { MAX_PROMPT_CHARS, Title, validZone } from "../automations/schema.js";
import type { Actor } from "../automations/service.js";
import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { withUserLock } from "../workspaces/lock.js";
import { appendNote, MEMORY_NOTE_MAX, oneLine } from "./memory.js";
import { AGENT_TOOLS } from "./plugin.js";
import { createRoutine, updateRoutine } from "./routines.js";
import { type AgentDeps, liveRoutines, peopleOf } from "./service.js";
import {
  type AgentAccess,
  accessOfTurn,
  liveAccess,
  requireRole,
} from "./shares.js";
import type { ToolCall } from "./turn-output.js";
import {
  type AgentRow,
  type Change,
  deciderOf,
  type PersonalAgentRequestView,
  type RequestRow,
  requestOf,
  storable,
  ToolPolicyInput,
  type TurnRow,
  withToolPolicyChange,
} from "./view.js";

/** S8. */
const MAX_PER_TURN = 5;
/** What the agent asked in the owner's own chat. */
const MAX_PENDING = 20;
/** What one person asked, themselves or through their chat. */
const MAX_PENDING_PER_PERSON = 10;
export const MAX_SUMMARY = 500;

// D41: the plugin's schemas are loose on purpose; these are the ones that count.
const Propose = z.strictObject({
  name: Title.refine(storable),
  instructions: z.string().trim().min(1).max(MAX_PROMPT_CHARS).refine(storable),
  schedule: z.unknown(),
});
const Pause = z.strictObject({ routineId: z.string() });
const Brief = z.strictObject({
  brief: z.string().trim().min(1).max(20_000).refine(storable),
});
const Remember = z.strictObject({
  note: z
    .string()
    .trim()
    .overwrite(oneLine)
    .min(1)
    .max(MEMORY_NOTE_MAX)
    .refine(storable),
});

const notFound = () => new HttpError(404, "not_found");
const stale = (message: string) =>
  new HttpError(409, "personal_agent_change_stale", message);
const outdated = () =>
  stale("This agent or routine changed since this was asked.");

/** A completed tool call as a change, or the reason it is dropped. Pure. */
export function changeOf(
  call: ToolCall,
  routines: { id: string; name: string }[],
):
  | { ok: true; summary: string; change: Change }
  | { ok: false; reason: string } {
  const ok = (summary: string, change: Change) => ({
    ok: true as const,
    summary: summary.slice(0, MAX_SUMMARY),
    change,
  });
  const drop = (reason: string) => ({ ok: false as const, reason });
  switch (call.tool) {
    case "agent_propose_routine": {
      const p = Propose.safeParse(call.input);
      if (!p.success) return drop("invalid_input");
      const s = cronOf(p.data.schedule);
      // cronOf takes any zone name; C1's create does not, and an approval must be able to apply.
      const schedule =
        s.ok && validZone(s.timeZone) ? scheduleOf(s.cron, s.timeZone) : null;
      if (schedule === null) return drop("schedule_refused");
      const { name, instructions } = p.data;
      return ok(`Add the routine "${name}".`, {
        newRoutine: { name, instructions, schedule },
      });
    }
    case "agent_pause_routine": {
      const p = Pause.safeParse(call.input);
      if (!p.success) return drop("invalid_input");
      const r = routines.find((x) => x.id === p.data.routineId);
      if (r === undefined) return drop("unknown_routine");
      return ok(`Pause the routine "${r.name}".`, {
        routineId: r.id,
        active: false,
      });
    }
    case "agent_set_brief": {
      const p = Brief.safeParse(call.input);
      if (!p.success) return drop("invalid_input");
      return ok("Change what this agent does.", { brief: p.data.brief });
    }
    case "agent_remember": {
      const p = Remember.safeParse(call.input);
      if (!p.success) return drop("invalid_input");
      return ok("Remember a note.", { memoryNote: p.data.note });
    }
    default:
      return drop("unknown_tool");
  }
}

// shortcut: grows by one key per dropped call for the life of the process; bound it if that ever shows in memory.
const loggedDrops = new Set<string>();

/** Pending requests of one person, or of the owner's own chat for null. */
async function pendingOf(
  db: Db,
  agentId: string,
  requestedBy: string | null,
): Promise<number> {
  const { n } = await db.kysely
    .selectFrom("app.agent_requests")
    .select((eb) => eb.fn.countAll<string>().as("n"))
    .where("agent_id", "=", agentId)
    .where("requested_by", "is not distinct from", requestedBy)
    .where("status", "=", "pending")
    .executeTakeFirstOrThrow();
  return Number(n);
}

/**
 * Files what a manager asks for, for the owner to decide, and answers it as the client's PersonalAgentPendingChange.
 * The same change again answers the request that already waits for the owner.
 * 409 personal_agent_change_limit over the person's limit.
 */
export async function askOwner(
  deps: Pick<AgentDeps, "db" | "config" | "now" | "log">,
  a: AgentAccess,
  summary: string,
  change: Change,
) {
  const { agent, userId } = a;
  const row = await withUserLock(`agent:${agent.id}`, async () => {
    requireRole(await liveAccess(deps, agent.id, userId), "manager");
    const pending = (await requestRows(deps)
      .where("agent_id", "=", agent.id)
      .where("requested_by", "=", userId)
      .where("status", "=", "pending")
      .execute()) as unknown as RequestRow[];
    const same = pending.find(
      (r) => !r.awaiting_requester && isDeepStrictEqual(r.change, change),
    );
    if (same !== undefined) return same;
    if (pending.length >= MAX_PENDING_PER_PERSON)
      throw new HttpError(
        409,
        "personal_agent_change_limit",
        "You have too many changes waiting for an answer.",
      );
    return (await deps.db.kysely
      .insertInto("app.agent_requests")
      .values({
        agent_id: agent.id,
        turn_id: null,
        call_id: null,
        requested_by: userId,
        summary,
        change: JSON.stringify(change),
        created_at: new Date(deps.now()),
      })
      .returningAll()
      .executeTakeFirstOrThrow()) as unknown as RequestRow;
  });
  const [request] = await requestViews(deps.db, a, [row]);
  return { request };
}

const isProposal = (c: ToolCall) =>
  (AGENT_TOOLS as readonly string[]).includes(c.tool);

/** S8: files each new proposal of the turn as a pending request. Idempotent on (turn, call); runs on every reader pass. */
export async function fileRequests(
  deps: AgentDeps,
  agent: AgentRow,
  turn: TurnRow,
  calls: ToolCall[],
): Promise<void> {
  // Other tools (web search, MCP) are not proposals.
  const proposals = calls.filter(isProposal);
  if (proposals.length === 0) return;
  const { db } = deps;
  const asker = await accessOfTurn(deps, agent, turn.share_id);
  // Nobody is left to say yes first.
  if (asker === undefined) return;
  const requestedBy = asker.role === "owner" ? null : asker.userId;
  const limit = requestedBy === null ? MAX_PENDING : MAX_PENDING_PER_PERSON;
  const [rows, filed, pending] = await Promise.all([
    liveRoutines(deps.automations.service, agent),
    db.kysely
      .selectFrom("app.agent_requests")
      .select("call_id")
      .where("turn_id", "=", turn.id)
      .execute(),
    pendingOf(db, agent.id, requestedBy),
  ]);
  const routines = rows.map((r) => ({ id: r.id, name: r.title ?? r.name }));
  const seen = new Set(filed.map((f) => f.call_id));
  let inTurn = seen.size;
  let open = pending;
  // Never the input: it is the model's text.
  const dropped = (call: ToolCall, reason: string) => {
    const key = `${turn.id}:${call.id}`;
    if (loggedDrops.has(key)) return;
    loggedDrops.add(key);
    deps.log(`agents request ${turn.id} ${call.tool} dropped ${reason}`);
  };
  for (const call of proposals) {
    if (seen.has(call.id)) continue;
    const c = changeOf(call, routines);
    if (!c.ok) {
      dropped(call, c.reason);
      continue;
    }
    if (inTurn >= MAX_PER_TURN) {
      dropped(call, "turn_limit");
      continue;
    }
    if (open >= limit) {
      dropped(call, "pending_limit");
      continue;
    }
    await db.kysely
      .insertInto("app.agent_requests")
      .values({
        agent_id: agent.id,
        turn_id: turn.id,
        call_id: call.id,
        requested_by: requestedBy,
        awaiting_requester: requestedBy !== null,
        summary: c.summary,
        change: JSON.stringify(c.change),
        created_at: new Date(deps.now()),
      })
      .onConflict((oc) => oc.columns(["turn_id", "call_id"]).doNothing())
      .execute();
    seen.add(call.id);
    inTurn++;
    open++;
  }
}

const requestRows = (deps: Pick<AgentDeps, "db">) =>
  deps.db.kysely.selectFrom("app.agent_requests").selectAll();

/** Rows as the caller sees them. */
export async function requestViews(
  db: Db,
  a: AgentAccess,
  rows: RequestRow[],
): Promise<PersonalAgentRequestView[]> {
  const people = await peopleOf(
    db,
    rows
      .flatMap((r) => [r.requested_by, r.decided_by])
      .filter((id) => id !== null),
  );
  return rows.map((r) => requestOf(r, a.agent, people, a.userId));
}

/**
 * What the caller may see: the owner every confirmed request, anyone else their own.
 * The newest pending ones, then the newest decided ones, 50 in all, oldest first.
 */
export async function listRequests(
  deps: Pick<AgentDeps, "db">,
  a: AgentAccess,
): Promise<RequestRow[]> {
  const rows = await requestRows(deps)
    .where("agent_id", "=", a.agent.id)
    .where((eb) =>
      a.role === "owner"
        ? eb("awaiting_requester", "=", false)
        : eb("requested_by", "=", a.userId),
    )
    .orderBy((eb) => eb("status", "=", "pending"), "desc")
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .limit(50)
    .execute();
  return (rows as unknown as RequestRow[]).sort(
    (a, b) =>
      new Date(a.created_at).getTime() - new Date(b.created_at).getTime() ||
      (a.id < b.id ? -1 : 1),
  );
}

async function apply(
  deps: ServerDeps,
  agent: AgentRow,
  change: Change,
  actor: Actor,
): Promise<void> {
  if ("newRoutine" in change) {
    // Takes the agent's lock itself; nothing here may hold it.
    await createRoutine(deps, agent, change.newRoutine, actor);
    return;
  }
  if ("routineId" in change) {
    const { routineId, ...edit } = change;
    await updateRoutine(deps, agent, routineId, edit, actor).catch(
      (e: unknown) => {
        if (
          e instanceof HttpError &&
          (e.status === 404 || e.code === "automation_archived")
        )
          throw outdated();
        throw e;
      },
    );
    return;
  }
  if ("memoryNote" in change) {
    await appendNote(
      deps,
      agent.id,
      change.memoryNote,
      { updatedBy: null, source: "request" },
      actor,
    ).catch((e: unknown) => {
      // AM8: the desktop shows its own words for the stale code; the request goes back to pending.
      if (e instanceof HttpError && e.code === "personal_agent_memory_full")
        throw stale(
          "This agent's memory is full. Edit the memory to make room, then ask again.",
        );
      throw e;
    });
    return;
  }
  const { brief, toolPolicy } = change;
  // biome-ignore lint/style/noNonNullAssertion: agentsOn has checked it.
  await deps.agents!.service.update(
    agent,
    {
      ...(brief !== undefined && { brief }),
      ...(toolPolicy !== undefined && {
        toolPolicy: (current) => {
          const next = withToolPolicyChange(current, toolPolicy);
          if (!ToolPolicyInput.safeParse(next).success) throw outdated();
          return next;
        },
      }),
    },
    actor,
  );
}

/**
 * D41: an answer. A request still with its person is theirs to pass on or refuse; after that only
 * the owner's yes applies it. Every answer claims the row first, so two clicks count once.
 */
export async function decideRequest(
  deps: ServerDeps,
  a: AgentAccess,
  requestId: string,
  decision: "approve" | "deny",
  actor: Actor,
): Promise<RequestRow> {
  // PostgreSQL answers a non-UUID in a uuid comparison with 22P02, which would be a 500.
  if (!z.uuid().safeParse(requestId).success) throw notFound();
  const { db } = deps;
  const { agent } = a;
  const row = (await requestRows(deps)
    .where("id", "=", requestId)
    .where("agent_id", "=", agent.id)
    .executeTakeFirst()) as unknown as RequestRow | undefined;
  if (row === undefined || deciderOf(row, agent) !== a.userId) throw notFound();
  const passOn = row.awaiting_requester && decision === "approve";
  const claimed = (await db.kysely
    .updateTable("app.agent_requests")
    .set(
      passOn
        ? { awaiting_requester: false }
        : {
            status: decision === "approve" ? "approved" : "denied",
            decided_by: actor.userId,
            decided_at: new Date(deps.now()),
          },
    )
    .where("id", "=", requestId)
    .where("status", "=", "pending")
    .where("awaiting_requester", "=", row.awaiting_requester)
    .returningAll()
    .executeTakeFirst()) as unknown as RequestRow | undefined;
  if (claimed === undefined) throw stale("This request was already answered.");
  if (decision === "approve" && !passOn)
    try {
      // shortcut: a crash between the claim and the apply leaves the request approved and unapplied; the owner asks the agent again.
      await apply(deps, agent, claimed.change, actor);
    } catch (e) {
      await db.kysely
        .updateTable("app.agent_requests")
        .set({ status: "pending", decided_by: null, decided_at: null })
        .where("id", "=", requestId)
        .where("status", "=", "approved")
        .execute()
        .catch((r: unknown) =>
          deps.log(
            `error: agents request reset ${requestId} ${r instanceof Error ? r.name : "unknown"}`,
          ),
        );
      throw e;
    }
  await auditedWrite(
    deps,
    {
      actorSub: actor.userId,
      actorKind: "user",
      ip: actor.ip,
      action: "personal_agent.request_decide",
      targetType: "personal_agent_request",
      targetId: requestId,
      after: { decision },
    },
    async () => {},
  );
  return claimed;
}
