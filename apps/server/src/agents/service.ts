import { randomUUID } from "node:crypto";
import type { Config, Db } from "@open-cowork/core";
import { auditedWrite } from "../admin/audit-write.js";
import { detailOf, jobsByAutomation } from "../automations/member-view.js";
import type { Actor } from "../automations/service.js";
import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { revokeWorkloadTokens } from "../mcp/tokens.js";
import { withUserLock } from "../workspaces/lock.js";
import { agentMonthSpend } from "./spend.js";
import { agentObjectName } from "./turn-render.js";
import {
  type AgentDetail,
  type AgentRow,
  agentDetailOf,
  iso,
  type Person,
  routineSummaryOf,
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
  toolPolicy?: Partial<ToolPolicy>;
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

/** The owner as the client shows a person. */
export async function ownerOf(db: Db, userId: string): Promise<Person> {
  const u = await db.kysely
    .selectFrom("app.users")
    .select(["name", "email"])
    .where("id", "=", userId)
    .executeTakeFirstOrThrow();
  return { memberId: userId, name: u.name ?? u.email };
}

/** Any owner's agent by id; for the turn runner, which acts with no caller. */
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

  /** D37: the caller's own agent, archived or not, or 404 not_found. Every agent route calls this first. */
  async owned(id: string, userId: string): Promise<AgentRow> {
    if (!UUID.test(id)) throw notFound();
    const r = await this.#rows()
      .where("id", "=", id)
      .where("user_id", "=", userId)
      .executeTakeFirst();
    if (r === undefined) throw notFound();
    return rowOf(r);
  }

  /** `owned`, and 409 personal_agent_archived for an archived one. */
  async live(id: string, userId: string): Promise<AgentRow> {
    const a = await this.owned(id, userId);
    if (a.archived_at !== null)
      throw new HttpError(
        409,
        "personal_agent_archived",
        "This agent was deleted.",
      );
    return a;
  }

  /** Live agents only, by created_at then id, each with its routines and pending-request count. One Job list call. */
  async list(userId: string): Promise<AgentDetail[]> {
    const rows = await this.#rows()
      .where("user_id", "=", userId)
      .where("archived_at", "is", null)
      .orderBy("created_at")
      .orderBy("id")
      .execute();
    return this.#details(userId, rows.map(rowOf));
  }

  async detail(a: AgentRow): Promise<AgentDetail> {
    // biome-ignore lint/style/noNonNullAssertion: one row in, one detail out.
    return (await this.#details(a.user_id, [a]))[0]!;
  }

  async #details(userId: string, agents: AgentRow[]): Promise<AgentDetail[]> {
    if (agents.length === 0) return [];
    const { service, cluster } = this.deps.automations;
    const ids = agents.map((a) => a.id);
    const now = this.deps.now();
    // Together is safe: the Job list is by the caller's own label and kept only under the caller's row ids.
    const [automations, jobs, owner, pending, spends] = await Promise.all([
      service.listOwned(userId),
      // A cluster failure costs only the routines' latest runs, never the answer.
      cluster.listOwnerJobs(userId).catch((e: unknown) => {
        this.deps.log(
          `error: agents jobs ${e instanceof Error ? e.name : "unknown"}`,
        );
        return [];
      }),
      ownerOf(this.deps.db, userId),
      this.deps.db.kysely
        .selectFrom("app.agent_requests")
        .select(["agent_id", (eb) => eb.fn.countAll<string>().as("n")])
        .where("agent_id", "in", ids)
        .where("status", "=", "pending")
        .groupBy("agent_id")
        .execute(),
      Promise.all(
        ids.map((id) => agentMonthSpend(this.deps.db, id, new Date(now))),
      ),
    ]);
    const byJob = jobsByAutomation(jobs);
    const counts = new Map(pending.map((p) => [p.agent_id, Number(p.n)]));
    return agents.map((a, i) => {
      const routines = automations
        .filter((r) => r.agent_id === a.id)
        .flatMap((r) => {
          const d = detailOf(r, byJob.get(r.id) ?? [], now);
          return d === null ? [] : [routineSummaryOf(d)];
        });
      return agentDetailOf(
        a,
        owner,
        routines,
        counts.get(a.id) ?? 0,
        // biome-ignore lint/style/noNonNullAssertion: one spend per agent.
        spends[i]!,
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

  /** Re-checks liveness under the agent's lock, so a PATCH racing a DELETE gets 409 (S11). */
  update(id: string, patch: AgentPatch, actor: Actor): Promise<AgentRow> {
    return withUserLock(`agent:${id}`, async () => {
      await this.live(id, actor.userId);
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
              ...(patch.toolPolicy !== undefined && {
                tool_policy: policyOf(patch.toolPolicy),
              }),
              ...(patch.monthlyBudgetMicros !== undefined && {
                monthly_budget_micros: patch.monthlyBudgetMicros,
              }),
              updated_at: now,
            })
            .where("id", "=", id)
            .where("user_id", "=", actor.userId)
            .execute(),
      );
      return this.owned(id, actor.userId);
    });
  }

  /** S11: archives the agent, stops its turn and archives its routines; the PVC stays. A repeat writes nothing but finishes a sweep an earlier call left undone. */
  archive(
    id: string,
    actor: Actor,
    stopTurn: (agentId: string) => Promise<void>,
  ): Promise<AgentRow> {
    return withUserLock(`agent:${id}`, async () => {
      const a = await this.owned(id, actor.userId);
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
      for (const r of await service.listOwned(actor.userId))
        if (r.agent_id === id && r.archived_at === null)
          // One failure does not undo the archive; a repeat DELETE retries the sweep.
          await service
            .archive(r.id, actor)
            .catch((e: unknown) =>
              this.deps.log(
                `error: agent ${id} routine archive ${r.id} ${e instanceof Error ? e.name : "error"}`,
              ),
            );
      return this.owned(id, actor.userId);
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
   * D40: removes an archived agent for good, in an order a failure can retry: its turn, its routines
   * (C1's remove, archived and hidden ones too: `automations.agent_id` has no on-delete action), its
   * turn Jobs, Secret and claim, then its row, which cascades its turns and requests. Deleting the
   * claim deletes the conversation; the volume's reclaim policy is Delete. 409 personal_agent_not_archived for a live one.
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
      // Under the start lock too: a start already past its live check would otherwise recreate the claim after its delete.
      await withUserLock(`agent-turn:${id}`, async () => {
        await stopTurn(id);
        const routines = await db.kysely
          .selectFrom("app.automations")
          .select("id")
          .where("agent_id", "=", id)
          .execute();
        for (const r of routines) await service.remove(r.id, actor);
        // Turn Jobs are listed by label (the Role allows it on Jobs); the claim is only ever deleted by name.
        for (const j of await cluster.listTurnJobs())
          if (j.metadata?.labels?.["open-cowork.dev/agent-id"] === id)
            await cluster.deleteJob(j.metadata.name ?? "", "Foreground");
        const name = agentObjectName(id);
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
