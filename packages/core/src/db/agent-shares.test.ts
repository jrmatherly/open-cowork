import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { type EngineCtx, forEachEngine, insert } from "../testing/index.js";
import { migrate } from "./migrate.js";

const code = (e: unknown) => (e as { code?: string }).code;
const failure = (p: Promise<unknown>) => p.catch((e: unknown) => e);

function rows(db: EngineCtx["db"]) {
  const user = async () => {
    const id = randomUUID();
    await insert(db, "app.users", { id, email: `${id}@x.test`, name: id });
    return id;
  };
  const agent = async () => {
    const id = randomUUID();
    const org = `org-${randomUUID()}`;
    await insert(db, "app.orgs", { id: org, slug: org, name: "Org" });
    await insert(db, "app.personal_agents", {
      id,
      org_id: org,
      user_id: await user(),
      name: "A",
      brief: "b",
    });
    return id;
  };
  const share = async (
    agent_id: string,
    extra: Record<string, unknown> = {},
  ) => {
    const id = randomUUID();
    await insert(db, "app.agent_shares", {
      id,
      agent_id,
      user_id: extra.user_id ?? (await user()),
      role: "collaborator",
      ...extra,
    });
    return id;
  };
  const turn = async (
    agent_id: string,
    extra: Record<string, unknown> = {},
  ) => {
    const id = randomUUID();
    await insert(db, "app.agent_turns", {
      id,
      agent_id,
      client_message_id: randomUUID(),
      message: "hi",
      ...extra,
    });
    return id;
  };
  const request = async (
    agent_id: string,
    extra: Record<string, unknown> = {},
  ) => {
    const id = randomUUID();
    await insert(db, "app.agent_requests", {
      id,
      agent_id,
      summary: "s",
      change: JSON.stringify({ brief: "x" }),
      ...extra,
    });
    return id;
  };
  return { user, agent, share, turn, request };
}

forEachEngine("schema 0025 agent shares", ({ db }) => {
  const { user, agent, share, turn, request } = rows(db);

  test("one_running_turn_per_thread", async () => {
    const a = await agent();
    const s = await share(a);
    await turn(a);
    await turn(a, { share_id: s });
    await turn(a, { share_id: await share(a) });
    const dup = await failure(turn(a, { share_id: s }));
    expect(code(dup)).toBe("23505");
    expect(String(dup)).toMatch(/agent_turns_one_running/);
  });

  test("a_client_message_id_is_unique_per_thread", async () => {
    const a = await agent();
    const m1 = { client_message_id: "m-1", status: "succeeded" };
    const share_id = await share(a);
    await turn(a, m1);
    await turn(a, { ...m1, share_id });
    const dup = await failure(turn(a, { ...m1, share_id }));
    expect(code(dup)).toBe("23505");
    expect(String(dup)).toMatch(/agent_turns_client_message/);
  });

  test("one_share_row_per_person", async () => {
    const a = await agent();
    for (const removed_at of [null, new Date()]) {
      const user_id = await user();
      await share(a, { user_id, removed_at });
      await expect(share(a, { user_id })).rejects.toThrow(
        /agent_shares_person/,
      );
    }
  });

  test("deleting_the_agent_deletes_shares_and_their_turns", async () => {
    const a = await agent();
    await turn(a, { share_id: await share(a) });
    await db.kysely
      .deleteFrom("app.personal_agents")
      .where("id", "=", a)
      .execute();
    for (const table of ["app.agent_shares", "app.agent_turns"] as const)
      expect(
        await db.kysely
          .selectFrom(table)
          .select("id")
          .where("agent_id", "=", a)
          .execute(),
      ).toEqual([]);
  });

  test("a_request_needs_a_turn_or_a_person", async () => {
    const a = await agent();
    await expect(request(a)).rejects.toThrow(/agent_requests_source_check/);
    await request(a, { requested_by: await user() });
    await request(a, { turn_id: await turn(a), call_id: "call_1" });
  });
});

forEachEngine(
  "schema 0025 over an older database",
  ({ db }) => {
    test("existing_rows_survive", async () => {
      const { agent, turn, request } = rows(db);
      const a = await agent();
      const t = await turn(a);
      const r = await request(a, { turn_id: t, call_id: "call_1" });
      await migrate(db);
      expect(
        await db.kysely
          .selectFrom("app.agent_turns")
          .select(["status", "share_id", "routine_id"])
          .where("id", "=", t)
          .executeTakeFirst(),
      ).toEqual({ status: "running", share_id: null, routine_id: null });
      expect(
        await db.kysely
          .selectFrom("app.agent_requests")
          .select(["status", "turn_id", "requested_by", "awaiting_requester"])
          .where("id", "=", r)
          .executeTakeFirst(),
      ).toEqual({
        status: "pending",
        turn_id: t,
        requested_by: null,
        awaiting_requester: false,
      });
    });
  },
  { until: "0024_artifacts" },
);
