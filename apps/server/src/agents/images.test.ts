import { randomBytes } from "node:crypto";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { accepts } from "@open-cowork/contract";
import { sql, withTx } from "@open-cowork/core";
import { Hono } from "hono";
import { beforeAll, beforeEach, expect, test, vi } from "vitest";
import type { AppEnv } from "../deps.js";
import { createApp } from "../http/app.js";
import { testAgents } from "../testing/agents.js";
import {
  createDesktopSessionRow,
  PUBLIC,
  seedUser,
  U1,
  U2,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { agentChatRoutes } from "./chat-routes.js";
import {
  attachImages,
  IMAGE_ID,
  IMAGE_MAX_BYTES,
  saveImage,
} from "./images.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

// 0xfb is not text, and gives base64 a `+` or `/`, which base64url writes differently.
const withBody = (...head: (string | number[])[]) =>
  Buffer.concat([
    ...head.map((h) => Buffer.from(h as string)),
    Buffer.alloc(41, 0xfb),
  ]);
const PNG = withBody([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IMAGES: [string, Buffer][] = [
  ["image/png", PNG],
  ["image/jpeg", withBody([0xff, 0xd8, 0xff])],
  ["image/gif", withBody("GIF87a")],
  ["image/gif", withBody("GIF89a")],
  ["image/webp", withBody("RIFF", [1, 2, 3, 4], "WEBP")],
];

forEachServerEngine("agent images", ({ db, config, clock }) => {
  let u1: string;
  let u2: string;
  beforeAll(async () => {
    await seedUser(db, U1);
    await seedUser(db, U2);
    u1 = await createDesktopSessionRow(db, U1);
    u2 = await createDesktopSessionRow(db, U2);
  });
  beforeEach(async () => {
    await db.kysely.deleteFrom("app.personal_agents").execute();
  });

  async function setup() {
    const { deps } = testAgents({ db, config, now: clock.now });
    const app = createApp(deps);
    const call = (method: string, path: string, body?: unknown, bearer = u1) =>
      request(app, method, path, { host: PUBLIC, bearer, body });
    const newAgent = async (): Promise<string> =>
      (
        await json(
          await call("POST", "/v1/personal-agents", { name: "A", brief: "B" }),
        )
      ).agent.id;
    const agentId = await newAgent();
    const chat = (id = agentId) => `/v1/personal-agents/${id}/standing-chat`;
    const upload = (body: object = {}, bearer = u1) =>
      call(
        "POST",
        `${chat()}/images`,
        {
          name: "a.png",
          mediaType: "image/png",
          data: PNG.toString("base64"),
          ...body,
        },
        bearer,
      );
    const read = (id: string, bearer = u1, agent = agentId) =>
      call("GET", `${chat(agent)}/files/${id}`, undefined, bearer);
    /** Saves one image in the owner's thread, past the route. */
    const save = async () =>
      (
        await saveImage(
          db,
          { agentId, shareId: null },
          { name: "a.png", mediaType: "image/png", bytes: PNG },
        )
      ).id;
    /** One after the other, a second apart: PGlite's clock has whole milliseconds. */
    const saveMany = async (n: number) => {
      const ids: string[] = [];
      for (let i = 0; i < n; i++) {
        await db.kysely
          .updateTable("app.agent_images")
          .set({ created_at: sql`created_at - interval '1 second'` })
          .execute();
        ids.push(await save());
      }
      return ids;
    };
    const newTurn = async () =>
      (
        await db.kysely
          .insertInto("app.agent_turns")
          .values({
            agent_id: agentId,
            client_message_id: randomBytes(8).toString("hex"),
            message: "hi",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    const stored = async () =>
      (
        await db.kysely
          .selectFrom("app.agent_images")
          .select("id")
          .where("agent_id", "=", agentId)
          .execute()
      )
        .map((r) => r.id)
        .sort();
    const share = () =>
      call("PUT", `/v1/personal-agents/${agentId}/shares/${U2}`, {
        role: "collaborator",
      });
    return {
      app,
      deps,
      call,
      agentId,
      newAgent,
      chat,
      upload,
      read,
      save,
      saveMany,
      newTurn,
      stored,
      share,
    };
  }

  test("an_uploaded_image_reads_back_byte_for_byte", async () => {
    const s = await setup();
    for (const [mediaType, bytes] of IMAGES) {
      const r = await s.upload({
        name: " photo é ",
        mediaType,
        data: bytes.toString("base64"),
      });
      expect(r.status).toBe(201);
      const image = await json(r);
      expect(accepts.personalAgentImage(image)).toBe(true);
      expect(image).toEqual({
        id: expect.stringMatching(IMAGE_ID),
        name: "photo é",
        mediaType,
        size: bytes.length,
      });
      for (const query of ["", "?inline=1"]) {
        const back = await s.read(`${image.id}${query}`);
        expect(back.status).toBe(200);
        expect(bytes.equals(Buffer.from(await back.arrayBuffer()))).toBe(true);
      }
    }
  });

  test("the_largest_image_is_stored", async () => {
    const s = await setup();
    const bytes = Buffer.alloc(IMAGE_MAX_BYTES);
    PNG.copy(bytes);
    const r = await s.upload({ data: bytes.toString("base64") });
    expect(r.status).toBe(201);
    const back = await s.read((await json(r)).id);
    expect(bytes.equals(Buffer.from(await back.arrayBuffer()))).toBe(true);
  }, 30_000);

  test("an_image_must_be_what_it_says", async () => {
    const s = await setup();
    const tooLarge = Buffer.alloc(IMAGE_MAX_BYTES + 1);
    PNG.copy(tooLarge);
    const png = PNG.toString("base64");
    const bad = {
      "a text file": { data: Buffer.from("hello, world").toString("base64") },
      "a PNG as a JPEG": { mediaType: "image/jpeg" },
      "another type": { mediaType: "image/svg+xml" },
      "a bad character": { data: `${png.slice(0, 20)}!${png.slice(20)}` },
      "a line break": { data: `${png.slice(0, 20)}\n${png.slice(20)}` },
      base64url: { data: PNG.toString("base64url") },
      "a data URL": { data: `data:image/png;base64,${png}` },
      "no data": { data: "" },
      "5,242,881 bytes": { data: tooLarge.toString("base64") },
      "an empty name": { name: "" },
      "a blank name": { name: "  " },
      "a NUL in the name": { name: "a\u0000.png" },
      "a long name": { name: "a".repeat(256) },
      "an extra field": { extra: 1 },
    };
    for (const [what, body] of Object.entries(bad)) {
      const r = await s.upload(body);
      expect([what, r.status, (await json(r)).error]).toEqual([
        what,
        400,
        "invalid_request",
      ]);
    }
    expect(await s.stored()).toEqual([]);
  });

  test("an_image_is_only_its_uploaders", async () => {
    const s = await setup();
    await s.share();
    const mine = (await json(await s.upload())).id;
    const theirs = (await json(await s.upload({}, u2))).id;
    expect((await s.read(mine)).status).toBe(200);
    expect((await s.read(theirs, u2)).status).toBe(200);
    const missing = `fl_${"0".repeat(32)}`;
    for (const r of [
      await s.read(mine, u2),
      await s.read(theirs),
      await s.read(mine, u1, await s.newAgent()),
      await s.read(missing),
      await s.read("x"),
      await s.read(mine.toUpperCase()),
      await s.read("%00"),
    ]) {
      expect(r.status).toBe(404);
      expect(await r.text()).toBe('{"error":"not_found"}');
    }
  });

  test("a_deleted_agent_takes_no_image_and_still_shows_its_own", async () => {
    const s = await setup();
    const { id } = await json(await s.upload());
    await s.call("DELETE", `/v1/personal-agents/${s.agentId}`);
    const r = await s.upload();
    expect(r.status).toBe(409);
    expect((await json(r)).error).toBe("personal_agent_archived");
    expect((await s.read(id)).status).toBe(200);
  });

  test("only_the_newest_12_unsent_images_are_kept", async () => {
    const s = await setup();
    await s.share();
    const theirs = (await json(await s.upload({}, u2))).id;
    const ids = await s.saveMany(3);
    const turn_id = await s.newTurn();
    const sent = ids.slice(0, 2);
    for (const [idx, id] of sent.entries())
      await db.kysely
        .updateTable("app.agent_images")
        .set({ turn_id, idx })
        .where("id", "=", id)
        .execute();
    ids.push(...(await s.saveMany(11)));
    expect(await s.stored()).toEqual([theirs, ...ids].sort());
    ids.push(...(await s.saveMany(2)));
    expect(await s.stored()).toEqual(
      [theirs, ...sent, ...ids.slice(-12)].sort(),
    );
  });

  test("uploads_at_once_all_succeed_and_leave_12", async () => {
    const s = await setup();
    await s.saveMany(12);
    const all = await Promise.all(Array.from({ length: 10 }, () => s.upload()));
    expect(all.map((r) => r.status)).toEqual(Array(10).fill(201));
    expect(await s.stored()).toHaveLength(12);
  });

  /** An upload whose body arrives only on `release`; `started` tells when the server first reads it. */
  function heldUpload(app: Hono<AppEnv>, path: string, bearer: string) {
    const body = Buffer.from(
      JSON.stringify({
        name: "a.png",
        mediaType: "image/png",
        data: PNG.toString("base64"),
      }),
    );
    let started = false;
    let release = () => {};
    const released = new Promise<void>((r) => {
      release = r;
    });
    const stream = new ReadableStream(
      {
        async pull(c) {
          started = true;
          await released;
          c.enqueue(new Uint8Array(body));
          c.close();
        },
      },
      { highWaterMark: 0 },
    );
    const answer = Promise.resolve(
      app.request(`https://${PUBLIC}${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          "content-type": "application/json",
          "content-length": String(body.length),
        },
        body: stream,
        duplex: "half",
      } as globalThis.RequestInit),
    );
    return { answer, release, started: () => started };
  }

  test("a_members_uploads_are_read_one_at_a_time", async () => {
    const s = await setup();
    await s.share();
    const path = `${s.chat()}/images`;
    const first = heldUpload(s.app, path, u1);
    await expect.poll(first.started).toBe(true);
    const second = heldUpload(s.app, path, u1);
    second.release();
    // Another member's upload starts later and is done while the first still waits for its body.
    expect((await s.upload({}, u2)).status).toBe(201);
    expect(second.started()).toBe(false);
    first.release();
    expect((await first.answer).status).toBe(201);
    expect((await second.answer).status).toBe(201);
    expect(second.started()).toBe(true);
  });

  test("access_lost_while_an_upload_waits_stores_nothing", async () => {
    for (const [bearer, lost, status] of [
      [u2, `/shares/${U2}`, 404],
      [u1, "", 409],
    ] as const) {
      const s = await setup();
      await s.share();
      const path = `${s.chat()}/images`;
      const first = heldUpload(s.app, path, bearer);
      await expect.poll(first.started).toBe(true);
      const second = heldUpload(s.app, path, bearer);
      second.release();
      const gone = await s.call(
        "DELETE",
        `/v1/personal-agents/${s.agentId}${lost}`,
      );
      expect(gone.status).toBeLessThan(300);
      first.release();
      expect((await first.answer).status).toBe(201);
      expect((await second.answer).status).toBe(status);
      expect(await s.stored()).toHaveLength(1);
    }
  });

  /** One read as the HTTP server runs it: its response is sent when `outgoing` closes. */
  function heldRead(app: Hono<AppEnv>, path: string, bearer: string) {
    const outgoing = new ServerResponse(new IncomingMessage(new Socket()));
    let answered = false;
    const answer = Promise.resolve(
      app.request(
        `https://${PUBLIC}${path}`,
        { headers: { authorization: `Bearer ${bearer}` } },
        { outgoing },
      ),
    ).finally(() => {
      answered = true;
    });
    return {
      answer,
      answered: () => answered,
      close: () => outgoing.destroy(),
    };
  }

  test("a_members_images_are_sent_one_at_a_time", async () => {
    const s = await setup();
    await s.share();
    const path = `${s.chat()}/files/${await s.save()}`;
    const theirs = (await json(await s.upload({}, u2))).id;
    const first = heldRead(s.app, path, u1);
    expect((await first.answer).status).toBe(200);
    const second = heldRead(s.app, path, u1);
    // Another member's read starts later and is done while the first is still being sent.
    expect((await s.read(theirs, u2)).status).toBe(200);
    expect(second.answered()).toBe(false);
    first.close();
    expect((await second.answer).status).toBe(200);
    second.close();
    // A refused read holds nothing back.
    expect((await s.read(`fl_${"0".repeat(32)}`)).status).toBe(404);
    expect((await s.read("x")).status).toBe(404);
  });

  test("access_lost_while_a_read_waits_sends_nothing", async () => {
    const s = await setup();
    await s.share();
    const path = `${s.chat()}/files/${(await json(await s.upload({}, u2))).id}`;
    const first = heldRead(s.app, path, u2);
    expect((await first.answer).status).toBe(200);
    const second = heldRead(s.app, path, u2);
    const gone = await s.call(
      "DELETE",
      `/v1/personal-agents/${s.agentId}/shares/${U2}`,
    );
    expect(gone.status).toBeLessThan(300);
    first.close();
    expect((await second.answer).status).toBe(404);
  });

  test("a_reader_who_left_while_waiting_gets_no_image", async () => {
    const s = await setup();
    const path = `${s.chat()}/files/${await s.save()}`;
    const first = heldRead(s.app, path, u1);
    await first.answer;
    const second = heldRead(s.app, path, u1);
    second.close();
    first.close();
    expect((await second.answer).status).toBe(404);
    // Sent only now: started beside the second, it could reach the queue first and hold it.
    const third = heldRead(s.app, path, u1);
    expect((await third.answer).status).toBe(200);
    third.close();
  });

  test("a_stalled_reader_is_cut_off", async () => {
    const s = await setup();
    const path = `${s.chat()}/files/${await s.save()}`;
    const log = vi.fn();
    const app = new Hono<AppEnv>().route(
      "/",
      agentChatRoutes({ ...s.deps, log }, { fileTransferMs: 200 }),
    );
    await heldRead(app, path, u1).answer;
    const second = heldRead(app, path, u1);
    expect((await second.answer).status).toBe(200);
    expect(log.mock.calls).toEqual([["agents: image download deadline"]]);
    second.close();
  });

  test("an_image_being_sent_is_not_trimmed", async (ctx) => {
    // PGlite has one session, so nothing runs beside an open transaction.
    if (db.engine !== "postgres") return ctx.skip();
    const s = await setup();
    const ids = await s.saveMany(12);
    const oldest = ids[0] as string;
    const turnId = await s.newTurn();
    const { saving } = await withTx(db, async (trx) => {
      await attachImages(trx, s.agentId, turnId, [oldest]);
      const saving = s.save();
      await expect
        .poll(
          async () =>
            (
              await sql`select 1 from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock'`.execute(
                db.kysely,
              )
            ).rows.length,
        )
        .toBe(1);
      return { saving };
    });
    ids.push(await saving);
    expect(await s.stored()).toEqual(ids.sort());
  });

  test("an_image_is_served_as_inert", async () => {
    const s = await setup();
    for (const [mediaType, bytes] of IMAGES) {
      const { id } = await json(
        await s.upload({
          name: "holiday.png",
          mediaType,
          data: bytes.toString("base64"),
        }),
      );
      const { headers } = await s.read(`${id}?inline=1`);
      expect(Object.fromEntries(headers)).toMatchObject({
        "content-type": mediaType,
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
        "content-security-policy": "sandbox; default-src 'none'",
        "content-disposition": "attachment",
      });
      expect(JSON.stringify([...headers])).not.toContain("holiday");
    }
  });
});
