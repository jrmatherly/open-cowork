import { randomUUID } from "node:crypto";
import type { Config, Db } from "@open-cowork/core";
import { auditedWrite } from "../admin/audit-write.js";
import { detailOf, jobsByAutomation } from "../automations/member-view.js";
import type { Actor } from "../automations/service.js";
import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { revokeWorkloadTokens } from "../mcp/tokens.js";
import { withUserLock } from "../workspaces/lock.js";
import {
  type AgentAccess,
  accessTo,
  asOwner,
  isMember,
  listShares,
  liveAccess,
  type Role,
  runIsShared,
} from "./shares.js";
import { agentMonthSpend } from "./spend.js";
import { agentObjectName } from "./turn-render.js";
import {
  type AgentDetail,
  type AgentRow,
  agentDetailOf,
  iso,
  type Person,
  routineSummaryOf,
  shareOf,
  type ToolPolicy,
} from "./view.js";

export type AgentDeps = {
  db: Db;
  config: Config;
  now: () => number;
  log: (line: string) => void;
  automations: NonNullable<ServerDeps["automations"]>;
};

export const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const notFound = () => new HttpError(404, "not_found");

const isUniqueViolation = (e: unknown) =>
  (e as { code?: unknown } | null)?.code === "23505";

/** S10: a stored policy always has both keys. */
const policyOf = (p: Partial<ToolPolicy>): string =>
  JSON.stringify({ connections: p.connections ?? {}, tools: p.tools ?? {} });

type Raw = Omit<AgentRow, "monthly_budget_micros" | "tool_policy"> & {
  monthly_budget_micros: string | number | null;
  tool_policy: unknown;
};

// PostgreSQL returns bigint as a string.
const rowOf = (r: Raw): AgentRow => ({
  ...r,
  tool_policy: r.tool_policy as ToolPolicy,
  monthly_budget_micros:
    r.monthly_budget_micros === null ? null : Number(r.monthly_budget_micros),
});

export type AgentPatch = {
  name?: string;
  brief?: string;
  /** A function gets the policy as it is under the agent's lock. */
  toolPolicy?: Partial<ToolPolicy> | ((current: ToolPolicy) => ToolPolicy);
  monthlyBudgetMicros?: number | null;
};

const agentRows = (db: Db) =>
  db.kysely
    .selectFrom("app.personal_agents")
    .select([
      "id",
      "org_id",
      "user_id",
      "name",
      "brief",
      "tool_policy",
      "monthly_budget_micros",
      "archived_at",
      "created_at",
      "updated_at",
    ]);

/** Users as the client shows a person, by id. */
export async function peopleOf(
  db: Db,
  userIds: string[],
): Promise<Map<string, Person>> {
  // `in ()` is a syntax error.
  if (userIds.length === 0) return new Map();
  const rows = await db.kysely
    .selectFrom("app.users")
    .select(["id", "name", "email"])
    .where("id", "in", userIds)
    .execute();
  return new Map(
    rows.map((u) => [u.id, { memberId: u.id, name: u.name ?? u.email }]),
  );
}

/** `peopleOf` for one user who exists. */
export async function personOf(db: Db, userId: string): Promise<Person> {
  const person = (await peopleOf(db, [userId])).get(userId);
  if (person === undefined) throw new Error("no such user");
  return person;
}

/** Any owner's agent by id, with no check of who asks. */
export async function agentById(
  db: Db,
  id: string,
): Promise<AgentRow | undefined> {
  const r = await agentRows(db).where("id", "=", id).executeTakeFirst();
  return r && rowOf(r);
}

export class AgentService {
  constructor(private readonly deps: AgentDeps) {}

  #rows() {
    return agentRows(this.deps.db);
  }

  /** Live agents only: the caller's own, then those shared with them, each by created_at then id. One Job list call per owner. */
  async list(userId: string): Promise<AgentDetail[]> {
    const shares = new Map(
      (
        await this.deps.db.kysely
          .selectFrom("app.agent_shares")
          .selectAll()
          .where("user_id", "=", userId)
          .where("removed_at", "is", null)
          .execute()
      ).map((s) => [s.agent_id, s]),
    );
    const rows = await this.#rows()
      .where((eb) =>
        eb.or([
          eb("user_id", "=", userId),
          ...(shares.size > 0 ? [eb("id", "in", [...shares.keys()])] : []),
        ]),
      )
      .where("archived_at", "is", null)
      .orderBy("created_at")
      .orderBy("id")
      .execute();
    const agents = rows.map(rowOf);
    const owners = [...new Set(agents.map((a) => a.user_id))];
    // An agent whose owner lost access is hidden, as in accessTo.
    const hidden = new Set(
      (
        await Promise.all(
          owners.map(async (id) =>
            id === userId || (await isMember(this.deps, id)) ? [] : [id],
          ),
        )
      ).flat(),
    );
    const own: AgentAccess[] = [];
    const shared: AgentAccess[] = [];
    for (const agent of agents) {
      const share = shares.get(agent.id);
      if (agent.user_id === userId) own.push(asOwner(agent));
      else if (share && !hidden.has(agent.user_id))
        shared.push({ agent, userId, role: share.role, share });
    }
    return this.#details([...own, ...shared]);
  }

  async detail(a: AgentAccess): Promise<AgentDetail> {
    // biome-ignore lint/style/noNonNullAssertion: one row in, one detail out.
    return (await this.#details([a]))[0]!;
  }

  /** An owner's routines, their Jobs by routine, and the owner as a person. */
  async #ofOwner(userId: string) {
    const { service, cluster } = this.deps.automations;
    const [automations, jobs, person] = await Promise.all([
      service.listOwned(userId),
      // A cluster failure costs only the routines' latest runs, never the answer.
      cluster.listOwnerJobs(userId).catch((e: unknown) => {
        this.deps.log(
          `error: agents jobs ${e instanceof Error ? e.name : "unknown"}`,
        );
        return [];
      }),
      personOf(this.deps.db, userId),
    ]);
    return { automations, byJob: jobsByAutomation(jobs), person };
  }

  async #details(views: AgentAccess[]): Promise<AgentDetail[]> {
    // One caller's views, so any of them names the caller.
    const caller = views[0]?.userId;
    if (caller === undefined) return [];
    const { db } = this.deps;
    const ownerIds = [...new Set(views.map((v) => v.agent.user_id))];
    const now = this.deps.now();
    const [owners, pending, spends, people] = await Promise.all([
      Promise.all(
        ownerIds.map(async (id) => [id, await this.#ofOwner(id)] as const),
      ).then((o) => new Map(o)),
      db.kysely
        .selectFrom("app.agent_requests")
        .select([
          "agent_id",
          "awaiting_requester",
          (eb) => eb.fn.countAll<string>().as("n"),
        ])
        .where(
          "agent_id",
          "in",
          views.map((v) => v.agent.id),
        )
        .where("status", "=", "pending")
        .where((eb) =>
          eb.or([
            eb("awaiting_requester", "=", false),
            eb("requested_by", "=", caller),
          ]),
        )
        .groupBy(["agent_id", "awaiting_requester"])
        .execute(),
      // The owner's spend and budget are private to them.
      Promise.all(
        views.map((v) =>
          v.role === "owner"
            ? agentMonthSpend(db, v.agent.id, new Date(now))
            : { monthMicros: 0, unpricedTokens: 0 },
        ),
      ),
      Promise.all(
        views.map((v) =>
          v.role === "collaborator" ? [] : listShares(db, v.agent.id),
        ),
      ),
    ]);
    // Only what the caller may answer: the owner confirmed requests, anyone else their own unconfirmed ones.
    const openRequests = (agentId: string, role: Role) =>
      Number(
        pending.find(
          (p) =>
            p.agent_id === agentId &&
            p.awaiting_requester === (role !== "owner"),
        )?.n ?? 0,
      );
    return views.map(({ agent, role, share }, i) => {
      // biome-ignore lint/style/noNonNullAssertion: one entry per owner.
      const owner = owners.get(agent.user_id)!;
      const routines = owner.automations
        .filter((r) => r.agent_id === agent.id)
        .flatMap((r) => {
          const jobs = owner.byJob.get(r.id) ?? [];
          const d = detailOf(
            r,
            share === null ? jobs : jobs.filter((j) => runIsShared(share, j)),
            now,
          );
          return d === null ? [] : [routineSummaryOf(d)];
        });
      return agentDetailOf(
        // The revision digest covers the budget, so it must not see it either.
        role === "owner" ? agent : { ...agent, monthly_budget_micros: null },
        owner.person,
        routines,
        openRequests(agent.id, role),
        // biome-ignore lint/style/noNonNullAssertion: one spend per agent.
        spends[i]!,
        // biome-ignore lint/style/noNonNullAssertion: one list per agent.
        { role, sharedWith: people[i]!.map(shareOf) },
      );
    });
  }

  /** D43 limits and the idempotency key; `created` is false when the key named an existing agent. */
  async create(
    input: {
      name: string;
      brief: string;
      toolPolicy?: Partial<ToolPolicy>;
      monthlyBudgetMicros?: number | null;
      idempotencyKey?: string;
    },
    actor: Actor,
  ): Promise<{ agent: AgentRow; created: boolean }> {
    const { userId } = actor;
    const byKey = async () => {
      if (input.idempotencyKey === undefined) return undefined;
      const r = await this.#rows()
        .where("user_id", "=", userId)
        .where("idempotency_key", "=", input.idempotencyKey)
        .executeTakeFirst();
      return r && { agent: rowOf(r), created: false };
    };
    const limit = this.deps.config.automations?.agentLimitPerUser ?? 0;
    // shortcut: a process-local lock, so two replicas could admit one agent over the limit; move to a session advisory lock if the server runs more than one replica.
    return withUserLock(`agent-create:${userId}`, async () => {
      // Inside the lock, so a resend racing its first create returns that agent rather than meeting the limit.
      const existing = await byKey();
      if (existing !== undefined) return existing;
      const all = await this.deps.db.kysely
        .selectFrom("app.personal_agents")
        .select("archived_at")
        .where("user_id", "=", userId)
        .execute();
      const live = all.filter((a) => a.archived_at === null).length;
      if (live >= limit)
        throw new HttpError(
          409,
          "personal_agent_limit_reached",
          limit === 0
            ? "Creating agents is turned off on this server."
            : `You have reached the limit of ${limit} agents. Delete one to create another.`,
        );
      if (all.length >= 2 * limit)
        throw new HttpError(
          409,
          "personal_agent_limit_reached",
          `You have ${all.length - live} deleted agents. Ask an administrator to remove some before you create another.`,
        );
      const now = new Date(this.deps.now());
      const id = randomUUID();
      try {
        const agent = await auditedWrite(
          this.deps,
          {
            actorSub: userId,
            actorKind: "user",
            ip: actor.ip,
            action: "personal_agent.create",
            targetType: "personal_agent",
            targetId: id,
            after: { name: input.name },
          },
          async (trx) =>
            rowOf(
              await trx
                .insertInto("app.personal_agents")
                .values({
                  id,
                  org_id: this.deps.config.org.id,
                  user_id: userId,
                  name: input.name,
                  brief: input.brief,
                  tool_policy: policyOf(input.toolPolicy ?? {}),
                  monthly_budget_micros: input.monthlyBudgetMicros ?? null,
                  idempotency_key: input.idempotencyKey ?? null,
                  created_at: now,
                  updated_at: now,
                })
                .returning([
                  "id",
                  "org_id",
                  "user_id",
                  "name",
                  "brief",
                  "tool_policy",
                  "monthly_budget_micros",
                  "archived_at",
                  "created_at",
                  "updated_at",
                ])
                .executeTakeFirstOrThrow(),
            ),
        );
        return { agent, created: true };
      } catch (e) {
        // Another replica's create with the same key won the insert.
        const raced = isUniqueViolation(e) ? await byKey() : undefined;
        if (raced !== undefined) return raced;
        throw e;
      }
    });
  }

  /** `agent` is one the caller may change. Re-checks liveness under its lock, so a PATCH racing a DELETE gets 409 (S11). */
  update(agent: AgentRow, patch: AgentPatch, actor: Actor): Promise<AgentRow> {
    const { id, user_id } = agent;
    return withUserLock(`agent:${id}`, async () => {
      const { agent: current } = await liveAccess(this.deps, id, user_id);
      const policy =
        typeof patch.toolPolicy === "function"
          ? patch.toolPolicy(current.tool_policy)
          : patch.toolPolicy;
      const now = new Date(this.deps.now());
      await auditedWrite(
        this.deps,
        {
          actorSub: actor.userId,
          actorKind: "user",
          ip: actor.ip,
          action: "personal_agent.update",
          targetType: "personal_agent",
          targetId: id,
          after: { fields: Object.keys(patch) },
        },
        (trx) =>
          trx
            .updateTable("app.personal_agents")
            .set({
              ...(patch.name !== undefined && { name: patch.name }),
              ...(patch.brief !== undefined && { brief: patch.brief }),
              ...(policy !== undefined && { tool_policy: policyOf(policy) }),
              ...(patch.monthlyBudgetMicros !== undefined && {
                monthly_budget_micros: patch.monthlyBudgetMicros,
              }),
              updated_at: now,
            })
            .where("id", "=", id)
            .execute(),
      );
      return (await accessTo(this.deps, id, user_id)).agent;
    });
  }

  /** S11: archives the agent, stops its turn and archives its routines; the PVC stays. A repeat writes nothing but finishes a sweep an earlier call left undone. */
  archive(
    agent: AgentRow,
    actor: Actor,
    stopTurn: (agentId: string) => Promise<void>,
  ): Promise<AgentRow> {
    const { id, user_id } = agent;
    return withUserLock(`agent:${id}`, async () => {
      const { agent: a } = await accessTo(this.deps, id, user_id);
      const now = new Date(this.deps.now());
      if (a.archived_at === null)
        await auditedWrite(
          this.deps,
          {
            actorSub: actor.userId,
            actorKind: "user",
            ip: actor.ip,
            action: "personal_agent.archive",
            targetType: "personal_agent",
            targetId: id,
            after: { name: a.name },
          },
          (trx) =>
            trx
              .updateTable("app.personal_agents")
              .set({ archived_at: now, updated_at: now })
              .where("id", "=", id)
              .execute(),
        );
      await stopTurn(id);
      const { service } = this.deps.automations;
      for (const r of await service.listOwned(user_id))
        if (r.agent_id === id && r.archived_at === null)
          // One failure does not undo the archive; a repeat DELETE retries the sweep.
          await service
            .archive(r.id, actor)
            .catch((e: unknown) =>
              this.deps.log(
                `error: agent ${id} routine archive ${r.id} ${e instanceof Error ? e.name : "error"}`,
              ),
            );
      return (await accessTo(this.deps, id, user_id)).agent;
    });
  }

  /** Every agent, for administrators. Never a brief. */
  async adminList(): Promise<
    {
      id: string;
      name: string;
      ownerUserId: string;
      ownerEmail: string;
      archivedAt: string | null;
      createdAt: string;
      routineCount: number;
    }[]
  > {
    const rows = await this.deps.db.kysely
      .selectFrom("app.personal_agents as p")
      .innerJoin("app.users as u", "u.id", "p.user_id")
      .select((eb) => [
        "p.id",
        "p.name",
        "p.user_id",
        "u.email",
        "p.archived_at",
        "p.created_at",
        eb
          .selectFrom("app.automations as a")
          .select((e) => e.fn.countAll<string>().as("n"))
          .whereRef("a.agent_id", "=", "p.id")
          .where("a.archived_at", "is", null)
          .as("routines"),
      ])
      .orderBy("p.created_at")
      .orderBy("p.id")
      .execute();
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      ownerUserId: r.user_id,
      ownerEmail: r.email,
      archivedAt: r.archived_at === null ? null : iso(r.archived_at),
      createdAt: iso(r.created_at),
      routineCount: Number(r.routines ?? 0),
    }));
  }

  /**
   * D40: removes an archived agent for good, in an order a failure can retry: its turns, its routines
   * (C1's remove, archived and hidden ones too: `automations.agent_id` has no on-delete action), its
   * turn Jobs, every thread's Secret and claim, then its row, which cascades its shares, turns and requests. Deleting a
   * claim deletes that conversation; the volume's reclaim policy is Delete. 409 personal_agent_not_archived for a live one.
   */
  purge(
    id: string,
    actor: Actor,
    stopTurn: (agentId: string) => Promise<void>,
  ): Promise<void> {
    return withUserLock(`agent:${id}`, async () => {
      if (!UUID.test(id)) throw notFound();
      const a = await agentById(this.deps.db, id);
      if (a === undefined) throw notFound();
      if (a.archived_at === null)
        throw new HttpError(
          409,
          "personal_agent_not_archived",
          "Only a deleted agent can be removed.",
        );
      const { db } = this.deps;
      const { service, cluster } = this.deps.automations;
      await stopTurn(id);
      const routines = await db.kysely
        .selectFrom("app.automations")
        .select("id")
        .where("agent_id", "=", id)
        .execute();
      for (const r of routines) await service.remove(r.id, actor);
      // Turn Jobs are listed by label (the Role allows it on Jobs); the claims are only ever deleted by name.
      for (const j of await cluster.listTurnJobs())
        if (j.metadata?.labels?.["open-cowork.dev/agent-id"] === id)
          await cluster.deleteJob(j.metadata.name ?? "", "Foreground");
      // Removed people too: their chats are still on their volumes.
      const shares = await db.kysely
        .selectFrom("app.agent_shares")
        .select("id")
        .where("agent_id", "=", id)
        .execute();
      // Under the start lock: a start already past its live check would otherwise recreate the claim after its delete.
      for (const thread of [id, ...shares.map((s) => s.id)])
        await withUserLock(`agent-turn:${thread}`, async () => {
          const name = agentObjectName(thread);
          await cluster.deleteSecret(name);
          // Kubernetes holds the claim's deletion until a terminating turn pod on it is gone.
          await cluster.deleteClaim(name);
        });
      await auditedWrite(
        this.deps,
        {
          actorSub: actor.userId,
          actorKind: "user",
          ip: actor.ip,
          action: "personal_agent.purge",
          targetType: "personal_agent",
          targetId: id,
          after: {
            name: a.name,
            ownerUserId: a.user_id,
            chatHistoryDeleted: true,
          },
        },
        async (trx) => {
          await revokeWorkloadTokens(
            trx,
            { kind: "automation", subjectRef: id },
            new Date(this.deps.now()),
          );
          await trx
            .deleteFrom("app.personal_agents")
            .where("id", "=", id)
            .execute();
        },
      );
    });
  }
}
