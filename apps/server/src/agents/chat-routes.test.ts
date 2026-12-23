import { accepts } from "@open-cowork/contract";
import { beforeAll, beforeEach, expect, test } from "vitest";
import { createApp } from "../http/app.js";
import { publishModel, testAgents } from "../testing/agents.js";
import {
  createDesktopSessionRow,
  PUBLIC,
  seedUser,
  U1,
  U2,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { type AgentImage, imagesOfTurns } from "./images.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(8),
]).toString("base64");

const text = (t: string) => JSON.stringify({ type: "text", part: { text: t } });

forEachServerEngine("standing chat routes", ({ db, config, clock }) => {
  let u1: string;
  let u2: string;
  beforeAll(async () => {
    await seedUser(db, U1);
    await seedUser(db, U2);
    u1 = await createDesktopSessionRow(db, U1);
    u2 = await createDesktopSessionRow(db, U2);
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
    const call = (method: string, path: string, body?: unknown, bearer = u1) =>
      request(app, method, path, { host: PUBLIC, bearer, body });
    const agent = await json(
      await call("POST", "/v1/personal-agents", { name: "A", brief: "B" }),
    );
    const base = `/v1/personal-agents/${agent.agent.id}`;
    // biome-ignore lint/style/noNonNullAssertion: testAgents sets it.
    const turns = deps.agents!.turns;
    const send = (clientMessageId: string, message = "hello", bearer = u1) =>
      call(
        "POST",
        `${base}/standing-chat`,
        { clientMessageId, message },
        bearer,
      );
    const shareWithU2 = () =>
      call("PUT", `${base}/shares/${U2}`, { role: "collaborator" });
    /** Waits for the background start of the agent's running turn to settle. */
    const settled = (turnId: string) =>
      // Joins the start the route set off, so it has finished when this resolves.
      turns.start(turnId);
    const thread = (bearer = u1) =>
      call("GET", `${base}/standing-chat`, undefined, bearer);
    const upload = async (name: string): Promise<AgentImage> =>
      json(
        await call("POST", `${base}/standing-chat/images`, {
          name,
          mediaType: "image/png",
          data: PNG,
        }),
      );
    const sendImages = (
      attachments: unknown[],
      clientMessageId = "c-1",
      message = "look",
    ) =>
      call("POST", `${base}/standing-chat`, {
        clientMessageId,
        message,
        attachments,
      });
    const turnRows = () =>
      db.kysely.selectFrom("app.agent_turns").selectAll().execute();
    return {
      deps,
      cluster,
      call,
      base,
      turns,
      send,
      shareWithU2,
      settled,
      thread,
      upload,
      sendImages,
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
        { clientMessageId: "c-1", message: " ", attachments: [] },
        "A message is required.",
      ],
      [
        {
          clientMessageId: "c-1",
          message: "hi",
          attachments: [{ imageId: "i1" }],
        },
        undefined,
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

  test("bad_images_are_refused", async () => {
    const s = await setup();
    const five: AgentImage[] = [];
    for (let i = 0; i < 5; i++) five.push(await s.upload(`${i}.png`));
    const [a] = five as [AgentImage];
    for (const [images, message] of [
      [five, "The input is not valid: attachments"],
      [[a, a], "Attach the image again."],
      [[{ ...a, id: `fl_${"0".repeat(32)}` }], "Attach the image again."],
      [[{ ...a, id: "a\u0000" }], "The input is not valid: attachments"],
    ] as const) {
      const r = await s.sendImages([...images]);
      expect(r.status).toBe(400);
      expect(await json(r)).toEqual({ error: "invalid_request", message });
    }
    expect(await s.turnRows()).toEqual([]);
  });

  test("a_resent_message_with_images_is_answered_with_its_turn", async () => {
    const s = await setup();
    const images = [await s.upload("b.png"), await s.upload("a.png")];
    const r = await s.sendImages(images);
    expect(r.status).toBe(201);
    const body = await json(r);
    expect(accepts.personalAgentTurn(body)).toBe(true);
    expect(body.turn.attachments).toEqual(images);
    await s.settled(body.turn.id);
    const again = await s.sendImages(images);
    expect(again.status).toBe(200);
    expect(await json(again)).toEqual(body);
  });

  test("an_images_name_type_and_size_are_the_stored_ones", async () => {
    const s = await setup();
    const image = await s.upload("a.png");
    const { turn } = await json(
      await s.sendImages(
        [{ ...image, name: "other", mediaType: "image/gif", size: 1 }],
        "c-1",
        "",
      ),
    );
    expect(turn).toMatchObject({ message: "", attachments: [image] });
    await s.settled(turn.id);
  });

  test("the_chat_lists_each_turns_images_in_order", async () => {
    const s = await setup();
    const [a, b, c] = [
      await s.upload("a.png"),
      await s.upload("b.png"),
      await s.upload("c.png"),
    ];
    const say = async (id: string, images: AgentImage[]) => {
      const { turn } = await json(await s.sendImages(images, id));
      await s.settled(turn.id);
      await s.call("POST", `${s.base}/standing-chat/stop`);
      s.cluster.reap(`turn-${turn.id}`);
      clock.advance(1000);
      return turn.id as string;
    };
    const ids = [
      await say("c-1", [c, a]),
      await say("c-2", []),
      await say("c-3", [b]),
    ];
    const body = await json(await s.thread());
    expect(accepts.personalAgentStandingChat(body)).toBe(true);
    expect(
      body.turns.map((t: { attachments?: unknown }) => t.attachments),
    ).toEqual([[c, a], undefined, [b]]);
    // The chat is polled every 1.5 s, so the bytes stay in the database.
    const read: string[] = [];
    const kysely = db.kysely.withPlugin({
      transformQuery: ({ node }) => {
        read.push(JSON.stringify(node));
        return node;
      },
      transformResult: async ({ result }) => result,
    });
    expect([...(await imagesOfTurns({ ...db, kysely }, ids)).keys()]).toEqual(
      expect.arrayContaining([ids[0], ids[2]]),
    );
    expect(read).toHaveLength(1);
    expect(read[0]).toContain('"media_type"');
    expect(read[0]).not.toMatch(/"data"|SelectAllNode/);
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

  test("each_person_reads_only_their_own_chat", async () => {
    const s = await setup();
    await s.shareWithU2();
    const both = [
      [u1, "from U1"],
      [u2, "from U2"],
    ] as const;
    for (const [bearer, message] of both) {
      const r = await s.send("c-1", message, bearer);
      expect(r.status).toBe(201);
      const { turn } = await json(r);
      expect(turn.message).toBe(message);
      await s.settled(turn.id);
    }
    // Only now, with both turns stored, could a resend find the other person's.
    for (const [bearer, message] of both) {
      const again = await s.send("c-1", "again", bearer);
      expect(again.status).toBe(200);
      expect((await json(again)).turn.message).toBe(message);
      const body = await json(await s.thread(bearer));
      expect(accepts.personalAgentStandingChat(body)).toBe(true);
      expect(body.turns.map((t: { message: string }) => t.message)).toEqual([
        message,
      ]);
    }
    await s.call("DELETE", `${s.base}/shares/${U2}`);
    expect((await s.thread(u2)).status).toBe(404);
  });

  test("stop_ends_only_the_callers_turn", async () => {
    const s = await setup();
    await s.shareWithU2();
    const a = (await json(await s.send("a"))).turn.id;
    const b = (await json(await s.send("b", "hi", u2))).turn.id;
    await Promise.all([s.settled(a), s.settled(b)]);
    const errors = async () =>
      Object.fromEntries((await s.turnRows()).map((t) => [t.id, t.error]));
    const stop = (bearer: string) =>
      s.call("POST", `${s.base}/standing-chat/stop`, undefined, bearer);
    expect((await stop(u2)).status).toBe(200);
    expect(await errors()).toEqual({ [a]: null, [b]: "stopped" });
    expect((await stop(u1)).status).toBe(200);
    expect(await errors()).toEqual({ [a]: "stopped", [b]: "stopped" });
  });
});
