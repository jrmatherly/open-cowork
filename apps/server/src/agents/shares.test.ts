import { randomUUID } from "node:crypto";
import type { V1Job } from "@kubernetes/client-node";
import { accepts } from "@open-cowork/contract";
import { beforeAll, beforeEach, expect, test, vi } from "vitest";
import { objectName } from "../automations/render.js";
import { createApp } from "../http/app.js";
import { HttpError } from "../http/errors.js";
import { AGENT_PATHS, publishModel, testAgents } from "../testing/agents.js";
import {
  auditCount,
  createDesktopSessionRow,
  lastAudit,
  PUBLIC,
  seedUser,
  U1,
  U2,
  U3,
  U4,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { askOwner } from "./requests.js";
import { accessTo, liveAccess, setShare } from "./shares.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

const DAY = 86_400_000;
const DAILY_9 = { kind: "daily", timezone: "UTC", hour: 9, minute: 0 };
const ROUTINE = { name: "R", instructions: "I", schedule: DAILY_9 };
const MCP = {
  introspection: { clientId: "vmcp", clientSecret: "s".repeat(32) },
  namespace: "mcp",
  policyName: "mcp-policy",
  vmcpName: "tools",
  internalPort: 8081,
};

forEachServerEngine("agent shares", ({ db, config, clock }) => {
  const bearers: Record<string, string> = {};
  beforeAll(async () => {
    for (const u of [U1, U2, U3, U4]) {
      await seedUser(db, u);
      bearers[u] = await createDesktopSessionRow(db, u);
    }
  });
  beforeEach(async () => {
    await db.kysely.deleteFrom("app.org_config_versions").execute();
    await db.kysely.deleteFrom("app.usage_events").execute();
    await db.kysely.deleteFrom("app.automations").execute();
    await db.kysely.deleteFrom("app.personal_agents").execute();
  });

  /** U1's agent, and calls signed in as anyone. */
  async function setup(o: { vmcp?: typeof fetch } = {}) {
    const { deps, cluster } = testAgents({ db, config, now: clock.now });
    if (o.vmcp !== undefined) {
      deps.config = { ...deps.config, mcp: MCP };
      deps.fetch = o.vmcp;
    }
    await publishModel(deps, "ocw-llms/m1");
    const app = createApp(deps);
    const call = (as: string, method: string, path: string, body?: unknown) =>
      request(app, method, `/v1/personal-agents${path}`, {
        host: PUBLIC,
        bearer: bearers[as],
        body,
      });
    const created = await call(U1, "POST", "", {
      name: "Helper",
      brief: "Sort my inbox.",
    });
    expect(created.status).toBe(201);
    const id = (await json(created)).agent.id as string;
    const share = (as: string, who: string, role: string) =>
      call(as, "PUT", `/${id}/shares/${who}`, { role });
    const unshare = (as: string, who: string) =>
      call(as, "DELETE", `/${id}/shares/${who}`);
    const list = async (as: string) => {
      const body = await json(await call(as, "GET", ""));
      expect(accepts.personalAgentList(body)).toBe(true);
      return body.items;
    };
    return { deps, cluster, call, id, share, unshare, list };
  }

  const shareRows = () =>
    db.kysely
      .selectFrom("app.agent_shares")
      .selectAll()
      .orderBy("id")
      .execute();
  const everything = async () => ({
    agents: await db.kysely
      .selectFrom("app.personal_agents")
      .selectAll()
      .execute(),
    shares: await shareRows(),
    routines: await db.kysely
      .selectFrom("app.automations")
      .selectAll()
      .execute(),
    turns: await db.kysely.selectFrom("app.agent_turns").selectAll().execute(),
    memory: await db.kysely
      .selectFrom("app.agent_memory")
      .selectAll()
      .execute(),
    requests: await db.kysely
      .selectFrom("app.agent_requests")
      .selectAll()
      .execute(),
    audits: await auditCount(db),
  });

  test("access_to_gives_the_owner_the_row_and_everyone_else_not_found", async () => {
    const s = await setup();
    // biome-ignore lint/style/noNonNullAssertion: testAgents wires agents.
    const { service } = s.deps.agents!;
    const mine = await accessTo(s.deps, s.id, U1);
    expect(mine).toMatchObject({ role: "owner", share: null, userId: U1 });
    expect(mine.agent.name).toBe("Helper");
    await service.archive(mine.agent, { userId: U1 }, async () => {});
    expect((await accessTo(s.deps, s.id, U1)).agent.archived_at).toBeInstanceOf(
      Date,
    );
    await expect(liveAccess(s.deps, s.id, U1)).rejects.toMatchObject({
      status: 409,
      code: "personal_agent_archived",
    });
    for (const [id, user] of [
      [s.id, U2],
      [randomUUID(), U1],
      ["x", U1],
    ] as const) {
      const e = await accessTo(s.deps, id, user).catch((e: unknown) => e);
      expect(e).toBeInstanceOf(HttpError);
      expect(e).toMatchObject({ status: 404, code: "not_found" });
    }
  });

  test("sharing_puts_the_agent_in_the_other_list", async () => {
    const s = await setup();
    const own = await json(
      await s.call(U2, "POST", "", { name: "Mine", brief: "b" }),
    );
    const r = await s.share(U1, U2, "collaborator");
    expect(r.status).toBe(200);
    const body = await json(r);
    expect(accepts.personalAgentShareList(body)).toBe(true);
    expect(body).toEqual({
      owner: { memberId: U1, name: U1 },
      items: [
        {
          memberId: U2,
          name: U2,
          role: "collaborator",
          createdAt: new Date(clock.now()).toISOString(),
        },
      ],
    });
    const audit = await lastAudit(db);
    expect(audit).toMatchObject({
      action: "personal_agent.share",
      actorSub: U1,
      targetId: s.id,
      after: { memberId: U2, role: "collaborator" },
    });

    const theirs = await s.list(U2);
    // Their own agents first, though this one is older.
    expect(theirs.map((d: { role: string }) => d.role)).toEqual([
      "owner",
      "collaborator",
    ]);
    expect(theirs[0].agent.id).toBe(own.agent.id);
    expect(theirs[1]).toMatchObject({
      agent: { id: s.id },
      role: "collaborator",
      sharedWith: [],
      canShare: false,
      listed: true,
    });
    expect(theirs[1].owner.memberId).toBe(U1);
    expect((await s.list(U1))[0].sharedWith).toEqual(body.items);

    await s.share(U1, U2, "manager");
    const asManager = (await s.list(U2))[1];
    expect(asManager.sharedWith).toHaveLength(1);
    expect(asManager.canShare).toBe(true);

    const gone = await s.unshare(U1, U2);
    expect(gone.status).toBe(200);
    expect((await json(gone)).items).toEqual([]);
    expect(await lastAudit(db)).toMatchObject({
      action: "personal_agent.unshare",
      after: { memberId: U2 },
    });
    expect(await s.list(U2)).toHaveLength(1);
    expect((await s.call(U2, "GET", `/${s.id}/tools`)).status).toBe(404);
  });

  test("a_stranger_gets_404_on_every_route", async () => {
    const s = await setup();
    await s.share(U1, U2, "manager");
    const before = await everything();
    const withAgent = AGENT_PATHS.filter((c) => c.includes("/:p"));
    expect(withAgent).toHaveLength(AGENT_PATHS.length - 2);
    for (const c of withAgent) {
      const [method = "", path = ""] = c.split(" ");
      const r = await s.call(
        U3,
        method,
        path
          .replace("/v1/personal-agents", "")
          .replace(":p", s.id)
          .replace(":p", U2),
      );
      expect([c, r.status]).toEqual([c, 404]);
      expect(await r.text()).toBe('{"error":"not_found"}');
    }
    expect(await everything()).toEqual(before);
  });

  test("the_role_matrix", async () => {
    const s = await setup();
    const routine = (await json(
      await s.call(U1, "POST", `/${s.id}/routines`, ROUTINE),
    )) as { automation: { id: string } };
    const rid = routine.automation.id;
    await s.share(U1, U2, "manager");
    await s.share(U1, U3, "collaborator");
    const base = `/${s.id}`;
    // [method, path, body, manager, collaborator]
    const read: [string, string, unknown, number, number][] = [
      ["GET", `${base}/tools`, undefined, 200, 200],
      ["GET", `${base}/memory`, undefined, 200, 200],
      ["PUT", `${base}/chat`, { workspaceId: "w", sessionId: "s" }, 200, 200],
      ["GET", `${base}/shares`, undefined, 200, 403],
      ["GET", `${base}/standing-chat`, undefined, 200, 200],
      ["POST", `${base}/standing-chat/stop`, undefined, 200, 200],
      ["GET", `${base}/requests`, undefined, 200, 200],
      ["GET", `${base}/runs`, undefined, 200, 200],
      ["GET", `${base}/runs/run-1`, undefined, 404, 404],
    ];
    const write: typeof read = [
      ["PATCH", base, { name: "Mine", brief: "Mine now." }, 400, 403],
      ["PATCH", base, { brief: "b", monthlyBudgetMicros: 1 }, 403, 403],
      ["PATCH", base, { monthlyBudgetMicros: 1 }, 403, 403],
      ["PATCH", base, { monthlyBudgetMicros: null }, 403, 403],
      ["DELETE", base, undefined, 403, 403],
      ["PUT", `${base}/shares/${U4}`, { role: "manager" }, 403, 403],
      ["PUT", `${base}/shares/${U3}`, { role: "manager" }, 403, 403],
      ["DELETE", `${base}/shares/${U2}`, undefined, 403, 403],
      [
        "POST",
        `${base}/requests/${randomUUID()}/decision`,
        { decision: "approve" },
        404,
        404,
      ],
      // From here on the manager's call writes: a request, then the change itself.
      ["PATCH", base, { brief: "Mine now." }, 202, 403],
      [
        "PATCH",
        base,
        { toolPolicy: { connections: { c: "block" } } },
        202,
        403,
      ],
      ["POST", `${base}/routines`, ROUTINE, 202, 403],
      ["PATCH", `${base}/routines/${rid}`, { active: false }, 202, 403],
      ["PATCH", base, { name: "Renamed" }, 200, 403],
      ["PATCH", base, { defaultExecutionTarget: "cloud" }, 200, 403],
      ["PUT", `${base}/memory`, { notes: "x", expectedVersion: 0 }, 200, 403],
      ["POST", `${base}/memory/notes`, { note: "y" }, 200, 403],
      ["PUT", `${base}/shares/${U4}`, { role: "collaborator" }, 200, 403],
      ["DELETE", `${base}/shares/${U4}`, undefined, 200, 403],
    ];
    const run = async (as: string, rows: typeof read, column: 3 | 4) => {
      for (const row of rows) {
        const [method, path, body] = row;
        const r = await s.call(as, method, path, body);
        const at = [method, path, JSON.stringify(body)];
        expect([...at, r.status]).toEqual([...at, row[column]]);
        if (r.status === 403)
          expect((await json(r)).error).toBe("personal_agent_role_required");
      }
    };
    const before = await everything();
    await run(U3, [...read, ...write], 4);
    expect(await everything()).toEqual(before);
    await run(U2, read, 3);
    await run(
      U2,
      write.filter((w) => w[3] >= 400),
      3,
    );
    expect(await everything()).toEqual(before);
    await run(
      U2,
      write.filter((w) => w[3] < 400),
      3,
    );
    const [own] = await s.list(U1);
    expect(own).toMatchObject({
      agent: { name: "Renamed" },
      revision: { brief: "Sort my inbox." },
      openRequestCount: 4,
    });
    expect(own.routines).toHaveLength(1);
    expect(own.routines[0].state).toBe("active");
    const message = { clientMessageId: "c-1", message: "hi" };
    const chat: typeof read = [
      ["POST", `${base}/standing-chat`, message, 201, 201],
    ];
    await run(U2, chat, 3);
    await run(U3, chat, 4);
    // Joins the starts the sends set off, so none outlives the test.
    const started = async (count: number) => {
      const { turns } = await everything();
      expect(turns).toHaveLength(count);
      for (const t of turns) await s.deps.agents?.turns.start(t.id);
    };
    await started(2);
    for (const as of [U2, U3])
      await s.call(as, "POST", `${base}/standing-chat/stop`);
    const now: typeof read = [["POST", `${base}/run`, {}, 202, 202]];
    await run(U2, now, 3);
    await run(U3, now, 4);
    await started(4);
  });

  test("anyone_can_duplicate_without_the_budget", async () => {
    const s = await setup();
    await s.call(U1, "PATCH", `/${s.id}`, { monthlyBudgetMicros: 5 });
    await s.share(U1, U2, "collaborator");
    const r = await s.call(U2, "POST", `/${s.id}/duplicate`);
    expect(r.status).toBe(201);
    const d = await json(r);
    expect(accepts.personalAgentDetail(d)).toBe(true);
    expect(d).toMatchObject({
      agent: { name: "Helper copy", ownerMemberId: U2 },
      role: "owner",
    });
    expect(d.revision.brief).toBe("Sort my inbox.");
    expect(d.spend.ownerBudgetMicros).toBeNull();
    const mine = await json(await s.call(U1, "POST", `/${s.id}/duplicate`));
    expect(mine.spend.ownerBudgetMicros).toBe(5);
  });

  test("a_manager_cannot_make_or_remove_managers", async () => {
    const s = await setup();
    await s.share(U1, U2, "manager");
    await s.share(U1, U4, "manager");
    const before = await shareRows();
    for (const r of [
      await s.share(U2, U3, "manager"),
      await s.share(U2, U2, "collaborator"),
      await s.share(U2, U2, "manager"),
      await s.share(U2, U4, "collaborator"),
      await s.unshare(U2, U4),
      await s.unshare(U2, U2),
    ]) {
      expect(r.status).toBe(403);
      expect((await json(r)).error).toBe("personal_agent_role_required");
    }
    expect(await shareRows()).toEqual(before);
    expect((await s.share(U2, U3, "collaborator")).status).toBe(200);
    expect((await s.unshare(U2, U3)).status).toBe(200);
    // A removed manager is a new person: the old role gives nobody a claim to the row.
    await s.unshare(U1, U4);
    expect((await s.share(U2, U4, "collaborator")).status).toBe(200);
  });

  test("a_collaborators_malformed_share_is_403_before_it_is_400", async () => {
    const s = await setup();
    await s.share(U1, U2, "manager");
    await s.share(U1, U3, "collaborator");
    expect((await s.share(U3, U4, "boss")).status).toBe(403);
    expect((await s.share(U2, U4, "boss")).status).toBe(400);
  });

  test("sharing_refuses_the_owner_a_non_member_and_a_51st_person", async () => {
    const s = await setup();
    const owner = await s.share(U1, U1, "collaborator");
    expect(owner.status).toBe(400);
    expect((await json(owner)).error).toBe("invalid_request");
    const outsider = randomUUID();
    await seedUser(db, outsider, { groups: [] });
    for (const id of [outsider, randomUUID(), "x", "a%00b"]) {
      const r = await s.share(U1, id, "collaborator");
      expect([id, r.status]).toEqual([id, 404]);
      expect(await r.text()).toBe('{"error":"not_found"}');
    }
    expect((await s.unshare(U1, "a%00b")).status).toBe(404);
    const people = Array.from({ length: 50 }, () => randomUUID());
    for (const id of people) await seedUser(db, id);
    await db.kysely
      .insertInto("app.agent_shares")
      .values(
        people.map((user_id) => ({
          agent_id: s.id,
          user_id,
          role: "collaborator" as const,
        })),
      )
      .execute();
    const full = await s.share(U1, U2, "collaborator");
    expect(full.status).toBe(409);
    expect(await json(full)).toEqual({
      error: "personal_agent_share_limit",
      message: "You can share an agent with at most 50 people.",
    });
    // Someone already on the list is not a 51st person.
    expect((await s.share(U1, people[0] as string, "manager")).status).toBe(
      200,
    );
    await s.unshare(U1, people[1] as string);
    expect((await s.share(U1, U2, "collaborator")).status).toBe(200);
  });

  test("sharing_again_starts_a_new_date_and_keeps_the_row", async () => {
    const s = await setup();
    const first = await json(await s.share(U1, U2, "collaborator"));
    const [before] = await shareRows();
    clock.advance(1000);
    // A role change is the same access, so it keeps its date.
    const promoted = await json(await s.share(U1, U2, "manager"));
    expect(promoted.items[0]).toEqual({ ...first.items[0], role: "manager" });
    await s.unshare(U1, U2);
    clock.advance(DAY);
    const again = await json(await s.share(U1, U2, "collaborator"));
    expect(again.items[0].createdAt).toBe(new Date(clock.now()).toISOString());
    const after = await shareRows();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: before?.id, removed_at: null });
  });

  test("a_repeat_share_writes_no_audit_row", async () => {
    const s = await setup();
    await s.share(U1, U2, "collaborator");
    const shared = await auditCount(db);
    expect((await s.share(U1, U2, "collaborator")).status).toBe(200);
    expect(await auditCount(db)).toBe(shared);
    await s.unshare(U1, U2);
    const removed = await auditCount(db);
    expect((await s.unshare(U1, U2)).status).toBe(200);
    expect((await s.unshare(U1, U1)).status).toBe(200);
    expect(await auditCount(db)).toBe(removed);
  });

  /** U2's chat with the agent: their share's id, a send, and what is left of a turn. */
  async function chatOfU2(s: Awaited<ReturnType<typeof setup>>) {
    await s.share(U1, U2, "collaborator");
    const share = (await shareRows())[0];
    if (share === undefined) throw new Error("no share");
    const send = async (clientMessageId: string) => {
      const r = await s.call(U2, "POST", `/${s.id}/standing-chat`, {
        clientMessageId,
        message: "hi",
      });
      expect(r.status).toBe(201);
      return (await json(r)).turn.id as string;
    };
    const turn = (id: string) =>
      db.kysely
        .selectFrom("app.agent_turns")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    const start = (id: string) => s.deps.agents?.turns.start(id);
    const liveTokens = () =>
      db.kysely
        .selectFrom("app.mcp_tokens")
        .select("id")
        .where("subject_ref", "=", s.id)
        .where("revoked_at", "is", null)
        .execute();
    return { name: `agt-${share.id}`, send, turn, start, liveTokens };
  }

  test("removing_a_person_stops_their_turn_revokes_its_token_and_deletes_their_secret", async () => {
    const s = await setup();
    const chat = await chatOfU2(s);
    const id = await chat.send("c-1");
    await chat.start(id);
    const own = await json(
      await s.call(U1, "POST", `/${s.id}/standing-chat`, {
        clientMessageId: "c-1",
        message: "mine",
      }),
    );
    await chat.start(own.turn.id);
    expect(s.cluster.secrets.has(chat.name)).toBe(true);
    expect(await chat.liveTokens()).toHaveLength(2);

    expect((await s.unshare(U1, U2)).status).toBe(200);
    expect(await chat.turn(id)).toMatchObject({
      status: "failed",
      error: "stopped",
    });
    expect(
      s.cluster.jobs.get(`turn-${id}`)?.metadata?.deletionTimestamp,
    ).toBeDefined();
    expect(s.cluster.secrets.has(chat.name)).toBe(false);
    expect(s.cluster.claims.has(chat.name)).toBe(true);
    expect((await s.call(U2, "GET", `/${s.id}/standing-chat`)).status).toBe(
      404,
    );
    // The owner's own chat goes on.
    const { status, token_id } = await chat.turn(own.turn.id);
    expect(status).toBe("running");
    expect(await chat.liveTokens()).toEqual([{ id: token_id }]);
    expect(s.cluster.secrets.has(`agt-${s.id}`)).toBe(true);
  });

  test("a_removal_during_a_start_leaves_no_secret", async () => {
    const s = await setup();
    // A start held at the claim ends before its Secret; one held at the Secret writes it after the stop.
    for (const step of ["createClaim", "applySecret"] as const) {
      const chat = await chatOfU2(s);
      let release = () => {};
      const held = new Promise<void>((ok) => {
        release = ok;
      });
      const real = s.cluster[step].bind(s.cluster) as (
        o: object,
      ) => Promise<void>;
      const spy = vi
        .spyOn(s.cluster, step)
        .mockImplementation(async (o: object) => {
          await held;
          return real(o);
        });
      const id = await chat.send(step);
      await vi.waitFor(() => expect(spy).toHaveBeenCalled());
      const removed = s.unshare(U1, U2);
      await vi.waitFor(async () =>
        expect((await chat.turn(id)).error).toBe("stopped"),
      );
      release();
      expect((await removed).status).toBe(200);
      spy.mockRestore();
      expect([step, s.cluster.secrets.has(chat.name)]).toEqual([step, false]);
      expect(await chat.liveTokens()).toEqual([]);
      const job = s.cluster.jobs.get(`turn-${id}`);
      expect(job === undefined || job.metadata?.deletionTimestamp).toBeTruthy();
      s.cluster.reap(`turn-${id}`);
    }
  });

  test("a_manager_removed_while_their_call_waits_changes_nothing", async () => {
    const s = await setup();
    await s.share(U1, U2, "manager");
    // Read before the removal, as a call that then waits for the agent's lock.
    const stale = await accessTo(s.deps, s.id, U2);
    await s.unshare(U1, U2);
    const before = await everything();
    const gone = { status: 404, code: "not_found" };
    await expect(
      setShare(s.deps, stale, U3, "collaborator", { userId: U2 }),
    ).rejects.toMatchObject(gone);
    await expect(
      askOwner(s.deps, stale, "Change the brief.", { brief: "b" }),
    ).rejects.toMatchObject(gone);
    expect(await everything()).toEqual(before);
  });

  test("sharing_again_waits_for_the_removal_to_finish", async () => {
    const s = await setup();
    await s.share(U1, U2, "collaborator");
    let release = () => {};
    const held = new Promise<void>((ok) => {
      release = ok;
    });
    const spy = vi
      .spyOn(s.cluster, "deleteSecret")
      .mockImplementationOnce(() => held);
    const removed = s.unshare(U1, U2);
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    let answered = false;
    const again = s.share(U1, U2, "collaborator").finally(() => {
      answered = true;
    });
    // Long enough for a share that does not wait to answer.
    await new Promise((ok) => setTimeout(ok, 100));
    expect(answered).toBe(false);
    expect((await shareRows())[0]?.removed_at).toBeInstanceOf(Date);
    release();
    expect((await removed).status).toBe(200);
    expect((await again).status).toBe(200);
    expect((await shareRows())[0]?.removed_at).toBeNull();
  });

  test("a_removal_that_could_not_delete_the_secret_is_finished_by_a_repeat", async () => {
    const s = await setup();
    const chat = await chatOfU2(s);
    await chat.start(await chat.send("c-1"));
    vi.spyOn(s.cluster, "deleteSecret").mockRejectedValueOnce(
      new Error("api down"),
    );
    const failed = await s.unshare(U1, U2);
    expect(failed.status).toBe(500);
    expect(await json(failed)).toEqual({ error: "internal_error" });
    expect((await shareRows())[0]?.removed_at).toBeInstanceOf(Date);
    expect(s.cluster.secrets.has(chat.name)).toBe(true);
    const audits = await auditCount(db);
    const again = await s.unshare(U1, U2);
    expect(again.status).toBe(200);
    expect((await json(again)).items).toEqual([]);
    expect(s.cluster.secrets.has(chat.name)).toBe(false);
    expect(await auditCount(db)).toBe(audits);
  });

  test("deleting_an_agent_deletes_every_threads_secret", async () => {
    const s = await setup();
    const chat = await chatOfU2(s);
    await chat.start(await chat.send("c-1"));
    const own = await json(
      await s.call(U1, "POST", `/${s.id}/standing-chat`, {
        clientMessageId: "c-1",
        message: "mine",
      }),
    );
    await chat.start(own.turn.id);
    // What a removal that failed left behind.
    await s.share(U1, U3, "collaborator");
    await s.unshare(U1, U3);
    const removed = (await shareRows()).find((r) => r.user_id === U3);
    const left = `agt-${removed?.id}`;
    s.cluster.secrets.set(left, {});
    const owners = `agt-${s.id}`;
    expect(s.cluster.secrets.size).toBe(3);

    const routine = await json(
      await s.call(U1, "POST", `/${s.id}/routines`, {
        name: "Digest",
        instructions: "Summarise.",
        schedule: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
      }),
    );
    // One that fails keeps neither the other Secrets nor the routines.
    const real = s.cluster.deleteSecret.bind(s.cluster);
    const spy = vi
      .spyOn(s.cluster, "deleteSecret")
      .mockImplementation(async (name) => {
        if (name === owners) throw new Error("api down");
        return real(name);
      });
    expect((await s.call(U1, "DELETE", `/${s.id}`)).status).toBe(500);
    expect(
      [...s.cluster.secrets.keys()].filter((n) => n.startsWith("agt-")),
    ).toEqual([owners]);
    const { archived_at } = await db.kysely
      .selectFrom("app.automations")
      .select("archived_at")
      .where("id", "=", routine.automation.id)
      .executeTakeFirstOrThrow();
    expect(archived_at).not.toBeNull();
    expect(await chat.liveTokens()).toEqual([]);
    spy.mockRestore();
    const again = await s.call(U1, "DELETE", `/${s.id}`);
    expect(again.status).toBe(200);
    expect((await json(again)).agent.state).toBe("archived");
    expect(s.cluster.secrets.has(owners)).toBe(false);
    expect([...s.cluster.claims.keys()].sort()).toEqual(
      [owners, chat.name].sort(),
    );
  });

  test("the_agent_hides_when_its_owner_is_not_a_member", async () => {
    const s = await setup();
    await s.share(U1, U2, "collaborator");
    const row = { user_id: U1, group_name: "cowork_users" };
    await db.kysely
      .deleteFrom("app.user_groups")
      .where("user_id", "=", U1)
      .execute();
    try {
      expect(await s.list(U2)).toEqual([]);
      expect((await s.call(U2, "GET", `/${s.id}/tools`)).status).toBe(404);
    } finally {
      await db.kysely.insertInto("app.user_groups").values(row).execute();
    }
    expect(await s.list(U2)).toHaveLength(1);
    expect((await s.call(U2, "GET", `/${s.id}/tools`)).status).toBe(200);
  });

  test("latest_run_hides_manual_and_earlier_runs", async () => {
    const s = await setup();
    const { automation } = await json(
      await s.call(U1, "POST", `/${s.id}/routines`, ROUTINE),
    );
    const row = await db.kysely
      .selectFrom("app.automations")
      .selectAll()
      .where("id", "=", automation.id)
      .executeTakeFirstOrThrow();
    /** Dates a stored Job and finishes it, so it does not block the next run. */
    const date = (job: V1Job | undefined, at: number) => {
      if (job?.metadata === undefined) throw new Error("no Job");
      job.metadata.creationTimestamp = new Date(at);
      job.status = { conditions: [{ type: "Complete", status: "True" }] };
      return job.metadata.name;
    };
    const start = clock.now();
    date(s.cluster.runScheduled(objectName(row)), start);
    clock.advance(DAY);
    await s.share(U1, U2, "collaborator");
    const latest = async (as: string) =>
      (await s.list(as))[0].routines[0].latestRun?.id;
    expect(await latest(U2)).toBeUndefined();
    const second = date(
      s.cluster.runScheduled(objectName(row)),
      clock.now() + 60_000,
    );
    const run = await json(await s.call(U1, "POST", `/${s.id}/run`, {}));
    const manual = date(s.cluster.jobs.get(run.run.id), clock.now() + 120_000);
    expect(await latest(U2)).toBe(second);
    expect(await latest(U1)).toBe(manual);
  });

  test("the_tools_panel_reads_as_the_caller", async () => {
    const vmcp: typeof fetch = async (_input, init) => {
      if (init?.method === "DELETE") return new Response(null);
      const body = JSON.parse(String(init?.body));
      if (body.method === "notifications/initialized")
        return new Response(null, { status: 202 });
      return Response.json(
        {
          jsonrpc: "2.0",
          id: body.id,
          result:
            body.method === "initialize"
              ? {}
              : { tools: [{ name: "c7_docs" }, { name: "c7_find" }] },
        },
        { headers: { "mcp-session-id": "s1" } },
      );
    };
    const s = await setup({ vmcp });
    await db.kysely.deleteFrom("app.mcp_backends").execute();
    await db.kysely.deleteFrom("app.mcp_tokens").execute();
    await db.kysely
      .insertInto("app.mcp_backends")
      .values({ id: "c7", kind: "entry", cr_name: "c", title: "C" })
      .execute();
    await s.call(U1, "PATCH", `/${s.id}`, {
      toolPolicy: { tools: { c7: { docs: "block" } } },
    });
    await s.share(U1, U2, "collaborator");
    const minted = () =>
      db.kysely
        .selectFrom("app.mcp_tokens")
        .select(["user_id", "subject_ref"])
        .orderBy("user_id")
        .execute();
    const body = await json(await s.call(U2, "GET", `/${s.id}/tools`));
    expect(accepts.personalAgentToolCatalog(body)).toBe(true);
    expect(
      body.connections[0].tools.map((t: { name: string; access: string }) => [
        t.name,
        t.access,
      ]),
    ).toEqual([
      ["docs", "block"],
      ["find", "allow"],
    ]);
    const theirs = { user_id: U2, subject_ref: `catalogue:${U2}` };
    expect(await minted()).toEqual([theirs]);
    // Nor does the owner get the list cached for someone else.
    await s.call(U1, "GET", `/${s.id}/tools`);
    expect(await minted()).toEqual([
      { user_id: U1, subject_ref: `catalogue:${U1}` },
      theirs,
    ]);
  });

  test("memory_says_who_may_edit_and_who_did", async () => {
    const s = await setup();
    await s.share(U1, U2, "manager");
    await s.share(U1, U3, "collaborator");
    const memory = async (as: string) => {
      const body = await json(await s.call(as, "GET", `/${s.id}/memory`));
      expect(accepts.personalAgentMemory(body)).toBe(true);
      return body;
    };
    for (const [who, canEdit] of [
      [U1, true],
      [U2, true],
      [U3, false],
    ] as const)
      expect(await memory(who)).toMatchObject({ canEdit, updatedBy: null });
    const put = await json(
      await s.call(U2, "PUT", `/${s.id}/memory`, {
        notes: "Likes tea.",
        expectedVersion: 0,
      }),
    );
    expect(put.updatedBy.memberId).toBe(U2);
    expect((await memory(U3)).updatedBy).toEqual({ memberId: U2, name: U2 });
  });

  test("the_owners_spend_and_budget_stay_private", async () => {
    const s = await setup();
    await s.call(U1, "PATCH", `/${s.id}`, { monthlyBudgetMicros: 1_000_000 });
    await db.kysely
      .insertInto("app.usage_events")
      .values({
        ts: new Date(clock.now()),
        user_id: U1,
        model: "m",
        provider: "p",
        in_tok: 1,
        out_tok: 1,
        cost_usd: "2",
        agent_id: s.id,
      })
      .execute();
    await s.share(U1, U2, "manager");
    const [own] = await s.list(U1);
    expect(own.spend).toMatchObject({
      monthMicros: 2_000_000,
      ownerBudgetMicros: 1_000_000,
      overBudget: true,
    });
    const [theirs] = await s.list(U2);
    expect(theirs.spend).toEqual({
      monthMicros: 0,
      unpricedTokens: 0,
      budgetMicros: null,
      ownerBudgetMicros: null,
      adminBudgetMicros: null,
      overBudget: false,
    });
    expect(theirs.revision.monthlyBudgetMicros).toBeNull();
    await s.call(U1, "PATCH", `/${s.id}`, { monthlyBudgetMicros: 7 });
    expect((await s.list(U1))[0].revision.digest).not.toBe(own.revision.digest);
    expect((await s.list(U2))[0].revision.digest).toBe(theirs.revision.digest);
  });
});
