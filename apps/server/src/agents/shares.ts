import type { V1Job } from "@kubernetes/client-node";
import type { Db } from "@open-cowork/core";
import { auditedWrite } from "../admin/audit-write.js";
import { type Actor, runView } from "../automations/service.js";
import { HttpError } from "../http/errors.js";
import { accessOf } from "../identity/access.js";
import { withUserLock } from "../workspaces/lock.js";
import { agentById } from "./agent-row.js";
import type { AgentDeps } from "./service.js";
import type { AgentRow } from "./view.js";

const MAX_SHARES = 50;

export type Role = "owner" | "manager" | "collaborator";

export type ShareRow = {
  id: string;
  agent_id: string;
  user_id: string;
  role: "manager" | "collaborator";
  created_at: Date;
  removed_at: Date | null;
};

/** Who the caller is to one agent. */
export type AgentAccess = { agent: AgentRow; userId: string } & (
  | { role: "owner"; share: null }
  | { role: ShareRow["role"]; share: ShareRow }
);

/** One person's chat with an agent. `id` names its volume, Secret and session. */
export type Thread = { id: string; userId: string; shareId: string | null };

export const threadOf = (a: AgentAccess): Thread => ({
  id: a.share?.id ?? a.agent.id,
  userId: a.userId,
  shareId: a.share?.id ?? null,
});

/** Every thread of the agent: the owner's, then one per person, removed ones too. */
export async function threadIds(db: Db, agentId: string): Promise<string[]> {
  const shares = await db.kysely
    .selectFrom("app.agent_shares")
    .select("id")
    .where("agent_id", "=", agentId)
    .execute();
  return [agentId, ...shares.map((s) => s.id)];
}

/** The agent as the caller may see it: the budget is the owner's, and so is a revision id, whose digest covers it. */
export const agentFor = ({ agent, role }: AgentAccess): AgentRow =>
  role === "owner" ? agent : { ...agent, monthly_budget_micros: null };

// Narrow, since the routes hold ServerDeps, where `automations` is optional.
type ReadDeps = Pick<AgentDeps, "db" | "config">;
type WriteDeps = Pick<AgentDeps, "db" | "config" | "now" | "log">;

const notFound = () => new HttpError(404, "not_found");

export const asOwner = (agent: AgentRow): AgentAccess => ({
  agent,
  userId: agent.user_id,
  role: "owner",
  share: null,
});

export const isMember = async (deps: ReadDeps, userId: string) =>
  (await accessOf(deps.db, deps.config, userId))?.isMember === true;

/** The person's row for the agent, a removed one too. */
const shareOfPerson = (
  db: Db,
  agentId: string,
  userId: string,
): Promise<ShareRow | undefined> =>
  db.kysely
    .selectFrom("app.agent_shares")
    .selectAll()
    .where("agent_id", "=", agentId)
    .where("user_id", "=", userId)
    .executeTakeFirst();

/** What a share gives now; undefined for a removed one, and when the owner is no longer a member. */
async function accessOfShare(
  deps: ReadDeps,
  agent: AgentRow,
  share: ShareRow | undefined,
): Promise<AgentAccess | undefined> {
  if (
    share === undefined ||
    share.removed_at !== null ||
    !(await isMember(deps, agent.user_id))
  )
    return undefined;
  return { agent, userId: share.user_id, role: share.role, share };
}

/** The access a turn runs on, as it is now; undefined once its share gives none. The owner's own thread always has access, so check `isMember` before spending. */
export async function accessOfTurn(
  deps: ReadDeps,
  agent: AgentRow,
  shareId: string | null,
): Promise<AgentAccess | undefined> {
  if (shareId === null) return asOwner(agent);
  const share = await deps.db.kysely
    .selectFrom("app.agent_shares")
    .selectAll()
    .where("id", "=", shareId)
    .executeTakeFirst();
  return accessOfShare(deps, agent, share);
}

/**
 * Who `userId` is to the agent, archived or not. Every agent route calls this first.
 * 404 not_found for anyone else, for a removed share, and when the owner is no longer a member.
 */
export async function accessTo(
  deps: ReadDeps,
  agentId: string,
  userId: string,
): Promise<AgentAccess> {
  const agent = await agentById(deps.db, agentId);
  if (agent === undefined) throw notFound();
  // No membership check: requireUser has made it.
  if (agent.user_id === userId) return asOwner(agent);
  const a = await accessOfShare(
    deps,
    agent,
    await shareOfPerson(deps.db, agentId, userId),
  );
  if (a === undefined) throw notFound();
  return a;
}

/** `accessTo`, and 409 personal_agent_archived for an archived agent. */
export async function liveAccess(
  deps: ReadDeps,
  agentId: string,
  userId: string,
): Promise<AgentAccess> {
  const a = await accessTo(deps, agentId, userId);
  if (a.agent.archived_at !== null)
    throw new HttpError(
      409,
      "personal_agent_archived",
      "This agent was deleted.",
    );
  return a;
}

/** 403 personal_agent_role_required unless `a.role` is one of `roles`. */
export function requireRole(a: AgentAccess, ...roles: Role[]): void {
  if (roles.includes(a.role)) return;
  throw new HttpError(
    403,
    "personal_agent_role_required",
    roles.includes("manager")
      ? "Only this agent's owner or a manager can do this."
      : "Only this agent's owner can do this.",
  );
}

/** Whether the caller may see the run: the owner (no share) every one, anyone else a scheduled one since their access began. */
export const runIsShared = (share: ShareRow | null, job: V1Job): boolean =>
  share === null ||
  (runView(job).trigger === "schedule" &&
    new Date(job.metadata?.creationTimestamp ?? 0).getTime() >=
      share.created_at.getTime());

/** The live shares, by created_at then id. */
export async function listShares(
  db: Db,
  agentId: string,
): Promise<(ShareRow & { name: string })[]> {
  const rows = await db.kysely
    .selectFrom("app.agent_shares as s")
    .innerJoin("app.users as u", "u.id", "s.user_id")
    .selectAll("s")
    .select(["u.name", "u.email"])
    .where("s.agent_id", "=", agentId)
    .where("s.removed_at", "is", null)
    .orderBy("s.created_at")
    .orderBy("s.id")
    .execute();
  return rows.map(({ email, name, ...s }) => ({ ...s, name: name ?? email }));
}

/** Runs `fn` under the agent's lock with the caller's access and the member's row, a removed one too, as they are now. */
const changeShare = (
  deps: WriteDeps,
  a: AgentAccess,
  memberId: string,
  fn: (now: AgentAccess, row: ShareRow | undefined) => Promise<void>,
): Promise<void> =>
  withUserLock(`agent:${a.agent.id}`, async () => {
    const now = await liveAccess(deps, a.agent.id, a.userId);
    const row = await shareOfPerson(deps.db, a.agent.id, memberId);
    requireRole(now, "owner", "manager");
    if (row?.removed_at === null && row.role === "manager")
      requireRole(now, "owner");
    return fn(now, row);
  });

/** Adds a person or changes their role. Only the owner may make or change a manager. */
export function setShare(
  deps: WriteDeps,
  a: AgentAccess,
  memberId: string,
  role: ShareRow["role"],
  actor: Actor,
): Promise<void> {
  return changeShare(deps, a, memberId, async (now, row) => {
    const live = row?.removed_at === null ? row : undefined;
    if (role === "manager") requireRole(now, "owner");
    const { agent } = now;
    if (memberId === agent.user_id)
      throw new HttpError(
        400,
        "invalid_request",
        "The owner already has this agent.",
      );
    if (!(await isMember(deps, memberId))) throw notFound();
    if (live?.role === role) return;
    if (
      live === undefined &&
      (await listShares(deps.db, agent.id)).length >= MAX_SHARES
    )
      throw new HttpError(
        409,
        "personal_agent_share_limit",
        `You can share an agent with at most ${MAX_SHARES} people.`,
      );
    const fresh = { created_at: new Date(deps.now()), removed_at: null };
    await auditedWrite(
      deps,
      {
        actorSub: actor.userId,
        actorKind: "user",
        ip: actor.ip,
        action: "personal_agent.share",
        targetType: "personal_agent",
        targetId: agent.id,
        after: { memberId, role },
      },
      (trx) =>
        trx
          .insertInto("app.agent_shares")
          .values({ agent_id: agent.id, user_id: memberId, role, ...fresh })
          // The row is the person's thread, so it is kept; only new access starts a new date.
          .onConflict((oc) =>
            oc
              .columns(["agent_id", "user_id"])
              .doUpdateSet({ role, ...(live === undefined && fresh) }),
          )
          .execute(),
    );
  });
}

/**
 * Ends a person's access, then their thread. Only the owner may remove a manager.
 * A repeat for someone already removed ends the thread again, so it finishes a removal whose `endThread` failed.
 */
export function removeShare(
  deps: WriteDeps,
  a: AgentAccess,
  memberId: string,
  actor: Actor,
  endThread: (threadId: string) => Promise<void>,
): Promise<void> {
  return changeShare(deps, a, memberId, async ({ agent }, row) => {
    if (row === undefined) return;
    // The row first, so a send in flight cannot start.
    if (row.removed_at === null)
      await auditedWrite(
        deps,
        {
          actorSub: actor.userId,
          actorKind: "user",
          ip: actor.ip,
          action: "personal_agent.unshare",
          targetType: "personal_agent",
          targetId: agent.id,
          after: { memberId },
        },
        (trx) =>
          trx
            .updateTable("app.agent_shares")
            .set({ removed_at: new Date(deps.now()) })
            .where("id", "=", row.id)
            .execute(),
      );
    // Still under the agent's lock, so sharing again waits and its first turn keeps its Secret.
    await endThread(row.id);
  });
}
