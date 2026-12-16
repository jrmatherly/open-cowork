import { accepts } from "@open-cowork/contract";
import { beforeAll, beforeEach, expect, test } from "vitest";
import { createApp } from "../http/app.js";
import { publishModel, testAgents } from "../testing/agents.js";
import {
  createDesktopSessionRow,
  PUBLIC,
  seedUser,
  U1,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

const text = (t: string) => JSON.stringify({ type: "text", part: { text: t } });

forEachServerEngine("standing chat routes", ({ db, config, clock }) => {
  let u1: string;
  beforeAll(async () => {
    await seedUser(db, U1);
    u1 = await createDesktopSessionRow(db, U1);
  });
  beforeEach(async () => {
    await db.kysely.deleteFrom("app.org_config_versions").execute();
    await db.kysely.deleteFrom("app.automations").execute();
    await db.kysely.deleteFrom("app.personal_agents").execute();
  });

  async function setup() {
    const { deps, cluster } = testAgents({ db, config, now: clock.now });
    await publishModel(deps, "ocw-llms/m1");
    const app = createApp(deps);
    const call = (method: string, path: string, body?: unknown) =>
      request(app, method, path, { host: PUBLIC, bearer: u1, body });
    const agent = await json(
      await call("POST", "/v1/personal-agents", { name: "A", brief: "B" }),
    );
    const base = `/v1/personal-agents/${agent.agent.id}`;
    // biome-ignore lint/style/noNonNullAssertion: testAgents sets it.
    const turns = deps.agents!.turns;
    const send = (clientMessageId: string, message = "hello") =>
      call("POST", `${base}/standing-chat`, { clientMessageId, message });
    /** Waits for the background start of the agent's running turn to settle. */
    const settled = (turnId: string) =>
      // start takes the agent's lock, so a second start runs after the route's one and finds the Job.
      turns.start(turnId);
    const thread = () => call("GET", `${base}/standing-chat`);
    const turnRows = () =>
      db.kysely.selectFrom("app.agent_turns").selectAll().execute();
    return {
      deps,
      cluster,
      call,
      base,
      turns,
      send,
      settled,
      thread,
      turnRows,
    };
  }

  test("the_thread_starts_empty", async () => {
    const s = await setup();
    const r = await s.thread();
    expect(r.status).toBe(200);
    const body = await json(r);
    expect(body).toEqual({ turns: [] });
    expect(accepts.personalAgentStandingChat(body)).toBe(true);
  });

  test("post_answers_with_the_running_turn_at_once", async () => {
    const s = await setup();
    const r = await s.call("POST", `${s.base}/standing-chat`, {
      clientMessageId: "AbC-1",
      message: " hello ",
    });
    expect(r.status).toBe(201);
    const body = await json(r);
    expect(accepts.personalAgentTurn(body)).toBe(true);
    expect(body.turn).toMatchObject({
      clientMessageId: "abc-1",
      message: "hello",
      status: "running",
    });
    const again = await s.call("POST", `${s.base}/standing-chat`, {
      clientMessageId: "AbC-1",
      message: " hello ",
    });
    expect(again.status).toBe(200);
    expect((await json(again)).turn.id).toBe(body.turn.id);
    await s.settled(body.turn.id);
  });

  test("the_thread_shows_progress_then_the_reply", async () => {
    const s = await setup();
    const { turn } = await json(await s.send("c-1"));
    await s.settled(turn.id);
    const name = `turn-${turn.id}`;
    s.cluster.logs.set(name, text("Working"));
    await s.turns.pass();
    const reads = s.cluster.reads;
    const ops = s.cluster.ops.length;
    const first = await json(await s.thread());
    expect(accepts.personalAgentStandingChat(first)).toBe(true);
    expect(first.turns).toHaveLength(1);
    expect(first.turns[0]).toMatchObject({
      status: "running",
      reply: "Working",
    });
    expect(s.cluster.reads).toBe(reads);
    expect(s.cluster.ops.length).toBe(ops);
    const job = s.cluster.jobs.get(name);
    if (job === undefined) throw new Error("no Job");
    job.status = { conditions: [{ type: "Complete", status: "True" }] };
    s.cluster.logs.set(name, [text("Working"), text("Done.")].join("\n"));
    await s.turns.pass();
    const after = s.cluster.reads;
    const opsAfter = s.cluster.ops.length;
    const second = await json(await s.thread());
    expect(accepts.personalAgentStandingChat(second)).toBe(true);
    expect(second.turns[0]).toMatchObject({
      status: "succeeded",
      reply: "Working\n\nDone.",
    });
    expect(second.turns[0].finishedAt).toMatch(/Z$/);
    expect(s.cluster.reads).toBe(after);
    expect(s.cluster.ops.length).toBe(opsAfter);
  });

  test("a_message_while_replying_is_409_busy", async () => {
    const s = await setup();
    const { turn } = await json(await s.send("c-1"));
    await s.settled(turn.id);
    const r = await s.send("c-2");
    expect(r.status).toBe(409);
    const body = await json(r);
    expect(body.error).toBe("personal_agent_chat_busy");
    expect(typeof body.message).toBe("string");
  });

  test("bad_sends_are_refused", async () => {
    const s = await setup();
    for (const [body, message] of [
      [{ clientMessageId: "c-1", message: "   " }, "A message is required."],
      [{ clientMessageId: "c-1", message: "x".repeat(16_001) }, undefined],
      [{ clientMessageId: "c 1", message: "hi" }, undefined],
      [{ clientMessageId: "c-1", message: "hi", extra: 1 }, undefined],
      [{ clientMessageId: "c-1", message: "a\u0000b" }, undefined],
      [{ clientMessageId: "c-1", message: "a\uD800b" }, undefined],
      [
        {
          clientMessageId: "c-1",
          message: "hi",
          attachments: [{ imageId: "i1" }],
        },
        "Images aren't available on this server.",
      ],
    ] as const) {
      const r = await s.call("POST", `${s.base}/standing-chat`, body);
      expect(r.status).toBe(400);
      const b = await json(r);
      expect(b.error).toBe("invalid_request");
      expect(typeof b.message).toBe("string");
      if (message !== undefined) expect(b.message).toBe(message);
    }
    expect(await s.turnRows()).toEqual([]);
  });

  test("references_and_handback_are_ignored", async () => {
    const s = await setup();
    const r = await s.call("POST", `${s.base}/standing-chat`, {
      clientMessageId: "c-1",
      message: "hi",
      attachments: [],
      references: [{ sessionId: "s1" }],
      handBack: true,
    });
    expect(r.status).toBe(201);
    await s.settled((await json(r)).turn.id);
  });

  test("stop_answers_and_fails_the_turn", async () => {
    const s = await setup();
    const { turn } = await json(await s.send("c-1"));
    await s.settled(turn.id);
    const r = await s.call("POST", `${s.base}/standing-chat/stop`);
    expect(r.status).toBe(200);
    const body = await json(await s.thread());
    expect(body.turns[0]).toMatchObject({ status: "failed", error: "stopped" });
    expect(accepts.personalAgentStandingChat(body)).toBe(true);
    expect((await s.call("POST", `${s.base}/standing-chat/stop`)).status).toBe(
      200,
    );
  });

  test("an_archived_agent_takes_no_message", async () => {
    const s = await setup();
    expect((await s.call("DELETE", s.base)).status).toBe(200);
    const r = await s.send("c-1");
    expect(r.status).toBe(409);
    const body = await json(r);
    expect(body.error).toBe("personal_agent_archived");
    expect(typeof body.message).toBe("string");
    expect((await s.thread()).status).toBe(200);
    expect(await s.turnRows()).toEqual([]);
  });
});
