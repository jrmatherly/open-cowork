import {
  NOTIFICATION_KEY_MAX,
  NOTIFICATION_MESSAGE_MAX,
  NOTIFICATION_TITLE_MAX,
} from "@open-cowork/contract";
import { beforeEach, expect, test } from "vitest";
import { mintCliToken, mintMcpToken } from "../mcp/tokens.js";
import { memberToolsRpc } from "../member-tools/mcp.js";
import { seedModelKey, seedUser, U1 } from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps } from "../testing/kit.js";

const SENT = "Sent to the member's OpenWork desktop app.";
const DUPLICATE =
  "The same notification was sent in the last day, so it was not sent again.";
const MINUTE =
  "Too many notifications in the last minute. Wait a minute before sending another.";

forEachServerEngine("notify member tool", ({ db, config }) => {
  const deps = () => makeTestDeps({ db, config });

  beforeEach(async () => {
    await db.kysely
      .deleteFrom("app.mcp_tokens")
      .where("user_id", "=", U1)
      .execute();
    await db.kysely.deleteFrom("app.users").where("id", "=", U1).execute();
    await seedUser(db, U1);
  });

  const token = async (
    kind: "desktop" | "workspace" | "automation" = "desktop",
    subjectRef: string | null = kind === "desktop"
      ? null
      : kind === "workspace"
        ? U1
        : "s",
  ) =>
    (
      await mintMcpToken(db, {
        userId: U1,
        clientKind: kind,
        subjectRef,
        scopes: ["mcp:read", "mcp:write"],
      })
    ).token;

  let n = 0;
  const notify = async (args: unknown, bearer: string) => {
    const reply = await memberToolsRpc(deps(), bearer, {
      jsonrpc: "2.0",
      id: ++n,
      method: "tools/call",
      params: { name: "notify", arguments: args },
    });
    expect(reply.status).toBe(200);
    // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
    const body = reply.body as any;
    expect(body.error).toBeUndefined();
    return body.result as {
      content: { type: string; text: string }[];
      isError?: boolean;
    };
  };
  const rows = () =>
    db.kysely
      .selectFrom("app.notifications")
      .selectAll()
      .where("user_id", "=", U1)
      .orderBy("created_at")
      .execute();

  test("each_client_kind_can_notify_and_the_row_names_it", async () => {
    await seedModelKey(db, U1);
    const bearers = [
      await token("desktop"),
      (await mintCliToken(db, U1)).token,
      await token("workspace"),
      await token("automation", "routine:r1"),
    ];
    for (const [i, bearer] of bearers.entries()) {
      const r = await notify({ message: `done ${i}` }, bearer);
      expect(r.isError).toBeUndefined();
      expect(r.content).toEqual([{ type: "text", text: SENT }]);
    }
    const stored = await rows();
    expect(stored.map((r) => r.client_kind)).toEqual([
      "desktop",
      "cli",
      "workspace",
      "automation",
    ]);
    expect(stored[3]).toMatchObject({
      client_kind: "automation",
      subject_ref: "routine:r1",
      message: "done 3",
      source: "tool",
    });
  });

  test("a_repeat_answers_the_duplicate_text_and_is_not_an_error", async () => {
    const t = await token();
    expect(
      (await notify({ message: "hi", key: "build-main" }, t)).content[0]?.text,
    ).toBe(SENT);
    const again = await notify({ message: "other", key: "build-main" }, t);
    expect(again.isError).toBeUndefined();
    expect(again.content[0]?.text).toBe(DUPLICATE);
    expect(await rows()).toHaveLength(1);
  });

  test("the_cap_is_an_error_result_not_a_500", async () => {
    const t = await token();
    for (let i = 0; i < 10; i++)
      expect((await notify({ message: `m${i}` }, t)).isError).toBeUndefined();
    const r = await notify({ message: "m10" }, t);
    expect(r).toEqual({
      content: [{ type: "text", text: MINUTE }],
      isError: true,
    });
    expect(await rows()).toHaveLength(10);
  });

  test("input_the_tool_does_not_take_is_refused", async () => {
    const t = await token();
    for (const args of [
      { message: "hi", link: "https://example.test" },
      { message: "hi", level: "inbox" },
      { message: "   " },
      { message: "hi", title: "  " },
      { message: "hi", key: " " },
      { message: "a\u0000b" },
      { message: "hi", title: "a\u0000b" },
      { message: "hi", key: "a\u0000b" },
      { message: "x".repeat(2001) },
    ])
      expect(
        (await notify(args, t)).isError,
        JSON.stringify(args).slice(0, 60),
      ).toBe(true);
    expect(await rows()).toEqual([]);
  });

  test("the_text_caps_match_the_client", async () => {
    const t = await token();
    const over = [
      { message: "m".repeat(NOTIFICATION_MESSAGE_MAX + 1) },
      { message: "hi", title: "t".repeat(NOTIFICATION_TITLE_MAX + 1) },
      { message: "hi", key: "k".repeat(NOTIFICATION_KEY_MAX + 1) },
    ];
    for (const args of over) expect((await notify(args, t)).isError).toBe(true);
    expect(await rows()).toEqual([]);
    const r = await notify(
      {
        message: "m".repeat(NOTIFICATION_MESSAGE_MAX),
        title: "t".repeat(NOTIFICATION_TITLE_MAX),
        key: "k".repeat(NOTIFICATION_KEY_MAX),
      },
      t,
    );
    expect(r.content[0]?.text).toBe(SENT);
    expect(await rows()).toMatchObject([
      {
        message: "m".repeat(NOTIFICATION_MESSAGE_MAX),
        title: "t".repeat(NOTIFICATION_TITLE_MAX),
        dedupe: `k:${"k".repeat(NOTIFICATION_KEY_MAX)}`,
      },
    ]);
  });
});
