import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, expect, test } from "vitest";
import { objectName } from "../automations/render.js";
import { createApp } from "../http/app.js";
import { publishModel, testAgents } from "../testing/agents.js";
import {
  ADMIN,
  auditCount,
  lastAuditOf,
  seedUser,
  U1,
  U2,
  U4,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";
import { withUserLock } from "../workspaces/lock.js";
import { createRoutine } from "./routine-routes.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

const BASE = "/api/admin/personal-agents";
const DAILY_9 = { kind: "daily", timezone: "UTC", hour: 9, minute: 0 };

forEachServerEngine(
  "admin personal agent routes",
  ({ db, deps: kitDeps, app: kitApp, clock, idp }) => {
    let admin: string;
    let member: string;
    beforeAll(async () => {
      // U1 is an administrator, U2 a member (as the C1 admin tests log in).
      admin = (await runLogin(kitApp, idp, { host: ADMIN, sub: U1 }))
        .cookie as string;
      member = (await runLogin(kitApp, idp, { host: ADMIN, sub: U2 }))
        .cookie as string;
      await seedUser(db, U4, { groups: [] });
    });
    beforeEach(async () => {
      await db.kysely.deleteFrom("app.org_config_versions").execute();
      await db.kysely.deleteFrom("app.automations").execute();
      await db.kysely.deleteFrom("app.personal_agents").execute();
    });

    function setup(o: { agentLimitPerUser?: number; on?: boolean } = {}) {
      const { deps, cluster } = testAgents({
        db,
        config: kitDeps.config,
        now: clock.now,
        agentLimitPerUser: o.agentLimitPerUser,
      });
      if (o.on === false) {
        deps.agents = undefined;
        deps.automations = undefined;
      }
      const app = createApp(deps);
      const call = (method: string, path: string, cookie = admin) =>
        request(app, method, path, { host: ADMIN, cookie });
      // biome-ignore lint/style/noNonNullAssertion: set by testAgents.
      const agents = () => deps.agents!.service;
      const make = async (userId: string, brief: string, archived = false) => {
        const actor = { userId, ip: "127.0.0.1" };
        const { agent } = await agents().create(
          { name: "Agent", brief },
          actor,
        );
        return archived
          ? agents().archive(agent, actor, async () => {})
          : agent;
      };
      return { deps, cluster, call, make };
    }

    const count = async (table: string, agentId: string) =>
      (
        await db.kysely
          // biome-ignore lint/suspicious/noExplicitAny: four tables, one column.
          .selectFrom(table as any)
          .selectAll()
          .where(
            table === "app.personal_agents" ? "id" : "agent_id",
            "=",
            agentId,
          )
          .execute()
      ).length;

    test("the_admin_list_shows_every_agent_without_its_brief", async () => {
      const s = setup();
      const a = await s.make(U2, "secret-brief-one");
      const b = await s.make(U4, "secret-brief-two", true);
      const r = await s.call("GET", BASE);
      expect(r.status).toBe(200);
      const text = await r.text();
      expect(text).not.toContain("secret-brief-one");
      expect(text).not.toContain("secret-brief-two");
      const { items } = JSON.parse(text);
      expect(items).toHaveLength(2);
      const byId = new Map(
        items.map((i: { id: string }) => [i.id, i] as const),
      );
      expect(byId.get(a.id)).toMatchObject({
        name: a.name,
        ownerUserId: U2,
        ownerEmail: `${U2}@x.test`,
        archivedAt: null,
        routineCount: 0,
      });
      expect(byId.get(b.id)).toMatchObject({
        ownerUserId: U4,
        ownerEmail: `${U4}@x.test`,
        archivedAt: expect.stringMatching(/Z$/),
        createdAt: expect.stringMatching(/Z$/),
      });
    });

    test("purge_removes_an_archived_agent_and_its_objects", async () => {
      const s = setup({ agentLimitPerUser: 1 });
      await publishModel(s.deps, "ocw-llms/m1");
      const live = await s.make(U2, "b1");
      const routine = await createRoutine(
        s.deps,
        live,
        { name: "Digest", instructions: "Summarise.", schedule: DAILY_9 },
        { userId: U2, ip: "127.0.0.1" },
      );
      const row = await db.kysely
        .selectFrom("app.automations")
        .selectAll()
        .where("id", "=", routine.automation.id)
        .executeTakeFirstOrThrow();
      const turn = await db.kysely
        .insertInto("app.agent_turns")
        .values({
          agent_id: live.id,
          client_message_id: "m1",
          message: "hi",
          status: "succeeded",
          finished_at: new Date(clock.now()),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db.kysely
        .insertInto("app.agent_requests")
        .values({
          agent_id: live.id,
          turn_id: turn.id,
          call_id: "c1",
          summary: "Change what this agent does.",
          change: JSON.stringify({ brief: "x" }),
        })
        .execute();
      // biome-ignore lint/style/noNonNullAssertion: set by testAgents.
      await s.deps.agents!.service.archive(
        live,
        { userId: U2, ip: "127.0.0.1" },
        async () => {},
      );
      // At the 2 × 1 cap: the owner cannot create a second agent.
      await s.make(U2, "b2", true);
      await expect(s.make(U2, "b3")).rejects.toMatchObject({ status: 409 });

      const r = await s.call("DELETE", `${BASE}/${live.id}`);
      expect(r.status).toBe(204);
      const name = `agt-${live.id}`;
      expect(s.cluster.ops).toEqual(
        expect.arrayContaining([
          `deleteAll ${objectName(row as never)}`,
          `deleteSecret ${name}`,
          `deleteClaim ${name}`,
        ]),
      );
      expect(s.cluster.ops.indexOf(`deleteClaim ${name}`)).toBeGreaterThan(
        s.cluster.ops.indexOf(`deleteAll ${objectName(row as never)}`),
      );
      for (const t of [
        "app.personal_agents",
        "app.agent_turns",
        "app.agent_requests",
        "app.automations",
      ])
        expect(await count(t, live.id)).toBe(0);
      expect(await lastAuditOf(db, "personal_agent.purge")).toMatchObject({
        actorSub: U1,
        targetId: live.id,
        after: { name: live.name, ownerUserId: U2, chatHistoryDeleted: true },
      });
      await s.make(U2, "b4");
    });

    test("purge_stops_a_running_turn_and_deletes_its_job", async () => {
      const s = setup();
      const a = await s.make(U2, "b1", true);
      const turn = await db.kysely
        .insertInto("app.agent_turns")
        .values({ agent_id: a.id, client_message_id: "m1", message: "hi" })
        .returning("id")
        .executeTakeFirstOrThrow();
      s.cluster.jobs.set(`turn-${turn.id}`, {
        metadata: {
          name: `turn-${turn.id}`,
          labels: {
            "open-cowork.dev/agent-id": a.id,
            "open-cowork.dev/turn-id": turn.id,
          },
        },
      });
      const r = await s.call("DELETE", `${BASE}/${a.id}`);
      expect(r.status).toBe(204);
      expect(s.cluster.ops).toContain(`deleteJob turn-${turn.id} Foreground`);
      expect(
        s.cluster.ops.indexOf(`deleteJob turn-${turn.id} Foreground`),
      ).toBeLessThan(s.cluster.ops.indexOf(`deleteClaim agt-${a.id}`));
    });

    /** Shares the agent with a live and a removed person, and stores all three threads' objects. */
    async function withThreads(s: ReturnType<typeof setup>, agentId: string) {
      const shares = await db.kysely
        .insertInto("app.agent_shares")
        .values([
          { agent_id: agentId, user_id: U1, role: "manager" },
          {
            agent_id: agentId,
            user_id: U4,
            role: "collaborator",
            removed_at: new Date(clock.now()),
          },
        ])
        .returning("id")
        .execute();
      const ids = [agentId, ...shares.map((r) => r.id)];
      for (const id of ids) {
        s.cluster.secrets.set(`agt-${id}`, {});
        s.cluster.claims.set(`agt-${id}`, {});
      }
      return ids;
    }

    test("purge_waits_for_a_turn_start_in_flight", async () => {
      for (const thread of [0, 1]) {
        const s = setup();
        const a = await s.make(U2, "b1", true);
        const id = (await withThreads(s, a.id))[thread];
        let release = () => {};
        const held = new Promise<void>((ok) => {
          release = ok;
        });
        // Stands in for a start that read the agent while it was live.
        const start = withUserLock(`agent-turn:${id}`, () => held);
        const purge = s.call("DELETE", `${BASE}/${a.id}`);
        await new Promise((ok) => setTimeout(ok, 50));
        expect(s.cluster.ops).not.toContain(`deleteSecret agt-${id}`);
        expect(s.cluster.ops).not.toContain(`deleteClaim agt-${id}`);
        release();
        await start;
        expect((await purge).status).toBe(204);
        expect(s.cluster.ops).toContain(`deleteClaim agt-${id}`);
      }
    });

    test("purge_deletes_every_claim_and_secret_of_every_thread", async () => {
      const s = setup();
      const a = await s.make(U2, "b1", true);
      const other = await s.make(U2, "b2", true);
      await withThreads(s, a.id);
      const kept = (await withThreads(s, other.id)).map((id) => `agt-${id}`);
      expect((await s.call("DELETE", `${BASE}/${a.id}`)).status).toBe(204);
      expect([...s.cluster.secrets.keys()]).toEqual(kept);
      expect([...s.cluster.claims.keys()]).toEqual(kept);
      expect(await count("app.agent_shares", a.id)).toBe(0);
    });

    test("a_purge_that_fails_on_the_second_claim_can_be_repeated", async () => {
      const s = setup();
      const a = await s.make(U2, "b1", true);
      await withThreads(s, a.id);
      const real = s.cluster.deleteClaim.bind(s.cluster);
      let calls = 0;
      s.cluster.deleteClaim = async (name: string) => {
        if (++calls === 2) throw new Error("boom");
        return real(name);
      };
      expect((await s.call("DELETE", `${BASE}/${a.id}`)).status).toBe(500);
      expect(s.cluster.claims.size).toBe(2);
      expect(await count("app.agent_shares", a.id)).toBe(2);
      expect((await s.call("DELETE", `${BASE}/${a.id}`)).status).toBe(204);
      expect(s.cluster.claims.size).toBe(0);
      expect(s.cluster.secrets.size).toBe(0);
      expect(await count("app.personal_agents", a.id)).toBe(0);
    });

    test("a_live_agent_is_not_purged", async () => {
      const s = setup();
      const a = await s.make(U2, "b1");
      const before = await auditCount(db);
      const r = await s.call("DELETE", `${BASE}/${a.id}`);
      expect(r.status).toBe(409);
      expect((await json(r)).error).toBe("personal_agent_not_archived");
      expect(await count("app.personal_agents", a.id)).toBe(1);
      expect(s.cluster.ops).toEqual([]);
      expect(await auditCount(db)).toBe(before);
    });

    test("a_failed_cluster_delete_keeps_the_row", async () => {
      const s = setup();
      const a = await s.make(U2, "b1", true);
      const real = s.cluster.deleteClaim.bind(s.cluster);
      let once = true;
      s.cluster.deleteClaim = async (name: string) => {
        if (once) {
          once = false;
          throw new Error("boom");
        }
        return real(name);
      };
      const r = await s.call("DELETE", `${BASE}/${a.id}`);
      expect(r.status).toBe(500);
      expect(await count("app.personal_agents", a.id)).toBe(1);
      expect((await s.call("DELETE", `${BASE}/${a.id}`)).status).toBe(204);
      expect(await count("app.personal_agents", a.id)).toBe(0);
    });

    test("a_member_is_403", async () => {
      const s = setup();
      const a = await s.make(U2, "b1", true);
      expect((await s.call("GET", BASE, member)).status).toBe(403);
      expect((await s.call("DELETE", `${BASE}/${a.id}`, member)).status).toBe(
        403,
      );
      expect(await count("app.personal_agents", a.id)).toBe(1);
    });

    test("an_unknown_id_is_404", async () => {
      const s = setup();
      for (const id of [randomUUID(), "x"]) {
        const r = await s.call("DELETE", `${BASE}/${id}`);
        expect(r.status).toBe(404);
        expect(await json(r)).toEqual({ error: "not_found" });
      }
      expect(s.cluster.ops).toEqual([]);
    });

    test("503_when_agents_are_off", async () => {
      const s = setup({ on: false });
      expect((await s.call("GET", BASE)).status).toBe(503);
      expect((await s.call("DELETE", `${BASE}/${randomUUID()}`)).status).toBe(
        503,
      );
      expect((await s.call("GET", BASE, member)).status).toBe(403);
    });
  },
  {
    idp: [
      {
        sub: U1,
        email: `${U1}@x.test`,
        name: "admin",
        groups: ["cowork_users", "cowork_admins"],
      },
      {
        sub: U2,
        email: `${U2}@x.test`,
        name: "member",
        groups: ["cowork_users"],
      },
    ],
  },
);
