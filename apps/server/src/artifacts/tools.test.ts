import { randomUUID } from "node:crypto";
import { insert } from "@open-cowork/core/testing";
import { beforeAll, expect, onTestFinished, test } from "vitest";
import type { ServerDeps } from "../deps.js";
import { mintMcpToken } from "../mcp/tokens.js";
import { memberToolsRpc } from "../member-tools/mcp.js";
import { seedUser } from "../testing/identity.js";
import {
  fakeClock,
  forEachServerEngine,
  makeTestDeps,
} from "../testing/kit.js";
import {
  listArtifacts,
  publishArtifact,
  setArtifactPinned,
} from "./service.js";

const PAGE = "<p>hi</p>";
const LIMIT_TEXT =
  "You have reached the limit of 50 artifacts. Publish over an existing title or delete one.";
const MINUTE =
  "Too many artifacts published in the last minute. Wait a minute before publishing again.";
const noTitle = (title: string) => `You have no artifact titled "${title}".`;

forEachServerEngine("artifact member tools", ({ db, config }) => {
  // Plain deps: the suite's shared deps proxy hands out a new bound `now` on each read.
  const clock = fakeClock();
  let deps: ServerDeps;
  beforeAll(() => {
    deps = makeTestDeps({ db, config }, { now: clock.now });
  });
  // The publish limiter lives in memory for the suite, so every test uses fresh members.
  const fresh = async () => {
    const id = randomUUID();
    await seedUser(db, id);
    return id;
  };
  const token = async (
    userId: string,
    kind: "desktop" | "automation" = "desktop",
    subjectRef = kind === "desktop" ? null : "s",
  ) =>
    (
      await mintMcpToken(db, {
        userId,
        clientKind: kind,
        subjectRef,
        scopes: ["mcp:read", "mcp:write"],
      })
    ).token;

  let n = 0;
  const call = async (name: string, args: unknown, bearer: string) => {
    const reply = await memberToolsRpc(deps, bearer, {
      jsonrpc: "2.0",
      id: ++n,
      method: "tools/call",
      params: { name, arguments: args },
    });
    expect(reply.status).toBe(200);
    // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
    const body = reply.body as any;
    expect(body.error).toBeUndefined();
    const r = body.result as {
      content: { type: string; text: string }[];
      isError?: boolean;
    };
    return { isError: r.isError, text: r.content[0]?.text ?? "" };
  };
  const rows = (ownerId: string) =>
    db.kysely
      .selectFrom("app.artifacts")
      .selectAll()
      .where("owner_id", "=", ownerId)
      .execute();

  test("a_desktop_token_publishes_and_the_member_lists_it", async () => {
    const u = await fresh();
    const r = await call(
      "publish_artifact",
      { title: " Sales ", html: PAGE, description: "Q4" },
      await token(u),
    );
    expect(r).toEqual({
      isError: undefined,
      text: 'Saved "Sales". Open Artifacts in OpenWork to view it.',
    });
    expect(await listArtifacts(deps, u)).toMatchObject([
      { title: "Sales", description: "Q4", source: "manual" },
    ]);
  });

  test("an_automation_token_publishes_as_scheduled", async () => {
    const u = await fresh();
    const t = await token(u, "automation", "routine:r1");
    expect(
      (await call("publish_artifact", { title: "Daily", html: PAGE }, t))
        .isError,
    ).toBeUndefined();
    expect(await rows(u)).toMatchObject([{ source: "scheduled" }]);
  });

  test("publishing_the_same_title_says_replaced", async () => {
    const u = await fresh();
    const t = await token(u);
    await call("publish_artifact", { title: "Sales", html: PAGE }, t);
    const r = await call(
      "publish_artifact",
      { title: "sales", html: "<p>new</p>" },
      t,
    );
    expect(r.text).toBe(
      'Replaced "sales". Open Artifacts in OpenWork to view it.',
    );
    expect(await rows(u)).toHaveLength(1);
  });

  test("publish_reply_says_the_pin_was_dropped", async () => {
    const u = await fresh();
    // A pinned row is in every member's list; later tests list other members.
    onTestFinished(async () => {
      await db.kysely
        .deleteFrom("app.artifacts")
        .where("owner_id", "=", u)
        .execute();
    });
    const board = await publishArtifact(deps, {
      userId: u,
      title: "T",
      html: PAGE,
      source: "manual",
      isAdmin: true,
    });
    await setArtifactPinned(deps, { userId: u, isAdmin: true }, board.id, true);
    const r = await call(
      "publish_artifact",
      { title: "T", html: PAGE },
      await token(u),
    );
    expect(r.text).toBe(
      'Replaced "T". It is no longer pinned for everyone, because only an administrator\'s changes keep a pin.',
    );
  });

  test("the_cap_refusal_is_an_error_result_with_the_message", async () => {
    const u = await fresh();
    for (let i = 0; i < 50; i++)
      await insert(db, "app.artifacts", {
        id: randomUUID(),
        owner_id: u,
        title: `seed${i}`,
        html: PAGE,
        revision_id: randomUUID(),
        source: "manual",
      });
    const r = await call(
      "publish_artifact",
      { title: "one more", html: PAGE },
      await token(u),
    );
    expect(r).toEqual({ isError: true, text: LIMIT_TEXT });
    expect(await rows(u)).toHaveLength(50);
  });

  test("html_over_the_cap_is_an_error_result", async () => {
    const u = await fresh();
    const t = await token(u);
    // 300,000 two-byte characters: under the length cap, over the byte cap.
    for (const html of ["é".repeat(300_000), "x".repeat(512 * 1024 + 1)]) {
      const r = await call("publish_artifact", { title: "Big", html }, t);
      expect(r.isError).toBe(true);
    }
    expect(await rows(u)).toEqual([]);
  });

  test("bad_titles_and_descriptions_are_error_results", async () => {
    const u = await fresh();
    const t = await token(u);
    for (const args of [
      { title: "   ", html: PAGE },
      { title: "t".repeat(256), html: PAGE },
      { title: "ok", html: PAGE, description: "d".repeat(2001) },
      { title: "ok", html: "" },
    ])
      expect(
        (await call("publish_artifact", args, t)).isError,
        JSON.stringify(args).slice(0, 40),
      ).toBe(true);
    for (const name of ["delete_artifact", "read_artifact"])
      for (const title of ["  ", "t".repeat(256)])
        expect((await call(name, { title }, t)).isError).toBe(true);
    expect(await rows(u)).toEqual([]);
  });

  test("delete_removes_only_the_callers_artifact", async () => {
    const [u1, u2] = [await fresh(), await fresh()];
    await call(
      "publish_artifact",
      { title: "Sales", html: PAGE },
      await token(u1),
    );
    expect(
      await call("delete_artifact", { title: "Sales" }, await token(u2)),
    ).toEqual({ isError: true, text: noTitle("Sales") });
    expect((await rows(u1)).filter((r) => r.retired_at === null)).toHaveLength(
      1,
    );
    expect(
      await call("delete_artifact", { title: "Sales" }, await token(u1)),
    ).toEqual({ isError: undefined, text: 'Deleted "Sales".' });
    expect(await listArtifacts(deps, u1)).toEqual([]);
  });

  test("read_returns_the_callers_own_html_and_data", async () => {
    const u = await fresh();
    const t = await token(u);
    const html = "<html><head></head><body><p>$& hi</p></body></html>";
    await call(
      "publish_artifact",
      { title: "Sales", html, data: { rows: [1, 2] } },
      t,
    );
    const r = await call("read_artifact", { title: "sales" }, t);
    expect(r.isError).toBeUndefined();
    expect(r.text).toBe(
      `Title: Sales\nDescription: none\nHTML:\n${html}\nData (JSON):\n{"rows":[1,2]}`,
    );
    expect(r.text).not.toContain("openworkData");
    await call(
      "publish_artifact",
      { title: "Plain", html: PAGE, description: "About" },
      t,
    );
    expect((await call("read_artifact", { title: "Plain" }, t)).text).toBe(
      `Title: Plain\nDescription: About\nHTML:\n${PAGE}\nData (JSON):\nnone`,
    );
  });

  test("a_blank_description_reads_as_none", async () => {
    const t = await token(await fresh());
    await call(
      "publish_artifact",
      { title: "Blank", html: PAGE, description: "   " },
      t,
    );
    expect((await call("read_artifact", { title: "Blank" }, t)).text).toContain(
      "\nDescription: none\n",
    );
  });

  test("read_of_another_members_title_is_not_found", async () => {
    const [u1, u2, adm] = [await fresh(), await fresh(), await fresh()];
    await call(
      "publish_artifact",
      { title: "Secret", html: "<p>secret</p>" },
      await token(u1),
    );
    const board = await publishArtifact(deps, {
      userId: adm,
      title: "Board",
      html: "<p>board</p>",
      source: "manual",
      isAdmin: true,
    });
    await setArtifactPinned(
      deps,
      { userId: adm, isAdmin: true },
      board.id,
      true,
    );
    expect((await listArtifacts(deps, u2)).map((r) => r.title)).toEqual([
      "Board",
    ]);
    const t2 = await token(u2);
    for (const title of ["Secret", "Board"]) {
      const r = await call("read_artifact", { title }, t2);
      expect(r).toEqual({ isError: true, text: noTitle(title) });
    }
  });

  test("read_of_a_retired_title_is_not_found", async () => {
    const u = await fresh();
    const t = await token(u);
    await call("publish_artifact", { title: "Old", html: PAGE }, t);
    await call("delete_artifact", { title: "Old" }, t);
    expect(await call("read_artifact", { title: "Old" }, t)).toEqual({
      isError: true,
      text: noTitle("Old"),
    });
  });

  test("the_catalogue_token_cannot_publish", async () => {
    const u = await fresh();
    const t = await token(u, "automation", `catalogue:${u}`);
    expect(
      (await call("publish_artifact", { title: "X", html: PAGE }, t)).isError,
    ).toBe(true);
    expect(await rows(u)).toEqual([]);
  });

  test("publishing_is_rate_limited_per_member", async () => {
    const [u1, u2] = [await fresh(), await fresh()];
    const t1 = await token(u1);
    for (let i = 0; i < 10; i++)
      expect(
        (await call("publish_artifact", { title: `p${i}`, html: PAGE }, t1))
          .isError,
      ).toBeUndefined();
    expect(
      await call("publish_artifact", { title: "p10", html: PAGE }, t1),
    ).toEqual({ isError: true, text: MINUTE });
    expect(
      (
        await call(
          "publish_artifact",
          { title: "other", html: PAGE },
          await token(u2),
        )
      ).isError,
    ).toBeUndefined();
    clock.advance(60_001);
    expect(
      (await call("publish_artifact", { title: "p10", html: PAGE }, t1))
        .isError,
    ).toBeUndefined();
    expect(await rows(u1)).toHaveLength(11);
  });
});
