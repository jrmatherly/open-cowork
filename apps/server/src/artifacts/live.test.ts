import { createHash, randomUUID } from "node:crypto";
import { accepts } from "@open-cowork/contract";
import { publish, saveDraft, sql, withTx } from "@open-cowork/core";
import type { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import type { AppEnv, ServerDeps } from "../deps.js";
import { createApp } from "../http/app.js";
import { mintMcpToken } from "../mcp/tokens.js";
import { memberToolsRpc } from "../member-tools/mcp.js";
import {
  type FakeVmcp,
  refuses,
  seedBackends,
  seedPolicy,
  startFakeVmcp,
  structured,
} from "../testing/fake-vmcp.js";
import {
  createDesktopSessionRow,
  lastAuditOf,
  PUBLIC,
  seedModelKey,
  seedUser,
  U1,
} from "../testing/identity.js";
import {
  fakeClock,
  forEachServerEngine,
  makeTestDeps,
  request,
} from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";

const PAGE = "<p>the author's page</p>";
const QUERY = {
  calls: [{ tool: "mail_read", arguments: { q: "SECRET-ARG" } }],
};
const STORED =
  '{"timeZone":"UTC","calls":[{"tool":"mail_read","arguments":{"q":"SECRET-ARG"}}]}';
const NOT_READY =
  "Live artifacts are not ready yet. An administrator must publish the tool policy first.";

forEachServerEngine(
  "live artifacts",
  (ctx) => {
    const { db } = ctx;
    const clock = fakeClock();
    let vmcp: FakeVmcp;
    let deps: ServerDeps;
    let app: Hono<AppEnv>;
    let owner: string;

    beforeAll(async () => {
      vmcp = await startFakeVmcp();
      await seedBackends(db, "mail");
    });
    afterAll(() => vmcp.close());
    beforeEach(async () => {
      // As main.ts does: one deps for the public app and the member tools.
      deps = makeTestDeps(
        { db, config: ctx.deps.config },
        { now: clock.now, fetch: vmcp.fetch },
      );
      app = createApp(deps);
      vmcp.calls.length = 0;
      vmcp.tools.clear();
      vmcp.tools.set("mail_read", structured({ n: "SECRET-RESULT" }));
      for (const t of [
        "app.artifacts",
        "app.mcp_policy_versions",
        "app.org_config_versions",
      ] as const)
        await db.kysely.deleteFrom(t).execute();
      await seedPolicy(db);
      owner = randomUUID();
      await seedUser(db, owner);
    });

    type Kind = "desktop" | "cli" | "workspace" | "automation";
    const tool = async (
      name: string,
      args: unknown,
      { user = owner, kind = "desktop" as Kind } = {},
    ) => {
      const { token } = await mintMcpToken(db, {
        userId: user,
        clientKind: kind,
        subjectRef: "s",
        scopes: ["mcp:read", "mcp:write"],
      });
      const reply = await memberToolsRpc(deps, token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      });
      // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
      const { result } = reply.body as any;
      return {
        failed: result.isError === true,
        text: result.content[0].text as string,
      };
    };
    const save = (extra: object = { query: QUERY }, by = {}) =>
      tool("publish_artifact", { title: "Board", html: PAGE, ...extra }, by);
    const rowOf = () =>
      db.kysely
        .selectFrom("app.artifacts")
        .selectAll()
        .where("owner_id", "=", owner)
        .executeTakeFirst();
    const pin = () =>
      db.kysely
        .updateTable("app.artifacts")
        .set({ on_dashboard: true })
        .where("owner_id", "=", owner)
        .execute();
    const get = async (
      user = owner,
      via: "handoff" | "workspace" = "handoff",
    ) => {
      const r = await request(app, "GET", `/v1/apps/${(await rowOf())?.id}`, {
        host: PUBLIC,
        bearer: await createDesktopSessionRow(db, user, via),
        ...(via === "workspace" && { env: { wsOwner: user } }),
      });
      expect(r.status).toBe(200);
      // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
      return (await r.json()) as any;
    };
    /** What the page's scripts find in `window.openworkLive`. */
    const liveIn = (html: string) =>
      JSON.parse(
        JSON.parse(/openworkLive=JSON\.parse\((".*")\);/.exec(html)?.[1] ?? ""),
      );

    test("a_query_is_stored_and_a_publish_without_one_makes_a_snapshot", async () => {
      expect(await save()).toEqual({
        failed: false,
        text: 'Saved "Board". Open Artifacts in OpenWork to view it. Its query ran once and every tool answered.',
      });
      expect((await rowOf())?.query).toBe(STORED);
      expect((await save({})).text).toBe(
        'Replaced "Board". Open Artifacts in OpenWork to view it.',
      );
      expect((await rowOf())?.query).toBeNull();
      vmcp.calls.length = 0;
      const body = await get();
      expect(body.html).not.toContain("openworkLive");
      expect(vmcp.calls).toEqual([]);
    });

    test("only_a_desktop_publishes_a_query", async () => {
      await seedModelKey(db, owner);
      for (const kind of ["cli", "workspace", "automation"] as const) {
        expect([kind, await save(undefined, { kind })]).toEqual([
          kind,
          {
            failed: true,
            text: "Live artifacts can only be published from the OpenWork desktop app.",
          },
        ]);
        expect(await rowOf()).toBeUndefined();
      }
      expect((await save({}, { kind: "workspace" })).failed).toBe(false);
      expect(vmcp.calls).toEqual([]);
    });

    test("a_refused_call_names_the_tool_and_saves_nothing", async () => {
      await withTx(db, async (t) => {
        const org = deps.config.org.id;
        const { version } = await saveDraft(
          t,
          org,
          { permission: { tools_mail_ask: "ask" } },
          owner,
        );
        await publish(t, org, version, owner);
      });
      for (const name of ["execute_capability", "crm_read", "mail_ask"]) {
        const r = await save({
          query: { calls: [...QUERY.calls, { tool: name }] },
        });
        expect(r.failed).toBe(true);
        expect(r.text).toContain(name);
        expect(await rowOf()).toBeUndefined();
      }
      expect(vmcp.calls).toEqual([]);
    });

    test("the_answer_names_the_entries_that_failed_and_holds_no_result", async () => {
      const r = await save({
        query: { calls: [...QUERY.calls, { tool: "mail_send" }] },
      });
      expect(r).toEqual({
        failed: false,
        text: 'Saved "Board". Open Artifacts in OpenWork to view it. Its query ran once and 1 of 2 calls failed: mail_send is not available here. It may not be marked read-only, or your organization has not granted it.',
      });
      expect(await rowOf()).toBeDefined();
    });

    test("the_answer_says_when_live_artifacts_are_not_ready", async () => {
      await db.kysely.deleteFrom("app.mcp_policy_versions").execute();
      expect(await save()).toEqual({
        failed: false,
        text: `Saved "Board". Open Artifacts in OpenWork to view it. Its query did not run: ${NOT_READY}`,
      });
      expect(await rowOf()).toBeDefined();
    });

    test("replacing_a_pinned_live_artifact_unpins_it_for_admins_too", async () => {
      owner = randomUUID();
      await seedUser(db, owner, { groups: ["cowork_users", "cowork_admins"] });
      const pinned = async () => (await rowOf())?.on_dashboard;
      const live = { query: QUERY };
      for (const [before, after, stays] of [
        [{}, {}, true],
        [live, live, false],
        [live, {}, false],
        [{}, live, false],
      ] as const) {
        await save(before);
        await pin();
        const r = await save(after);
        const name = JSON.stringify([before, after]);
        expect(await pinned(), name).toBe(stays);
        expect(r.text.includes("no longer pinned"), name).toBe(!stays);
        expect(
          (await lastAuditOf(db, "artifact.publish"))?.after,
          name,
        ).toEqual(
          stays
            ? expect.not.objectContaining({ unpinned: true })
            : expect.objectContaining({ unpinned: true }),
        );
      }
    });

    test("the_audit_row_names_the_tools_and_not_the_arguments", async () => {
      await save();
      const after = (await lastAuditOf(db, "artifact.publish"))?.after;
      expect(after).toMatchObject({
        live: true,
        tools: ["mail_read"],
        querySha256: createHash("sha256").update(STORED).digest("hex"),
      });
      expect(JSON.stringify(after)).not.toContain("SECRET");
    });

    test("the_owner_gets_the_page_with_the_results", async () => {
      await save();
      const body = await get();
      expect(accepts.savedAppDetail(body)).toBe(true);
      expect(body.html).toContain(PAGE);
      expect(liveIn(body.html)).toEqual({
        results: [
          { tool: "mail_read", ok: true, data: { n: "SECRET-RESULT" } },
        ],
      });
      expect(body.previewNotice).toBeNull();
      expect(body.view.dataMode).toBe("snapshot");
    });

    test("a_run_that_cannot_start_leaves_the_page_saved_and_a_notice", async () => {
      await sql`create function app.no_token() returns trigger language plpgsql as $$ begin raise exception 'SECRET-DB'; end $$`.execute(
        db.kysely,
      );
      await sql`create trigger no_token before insert on app.mcp_tokens for each row when (new.client_kind = 'artifact') execute function app.no_token()`.execute(
        db.kysely,
      );
      try {
        const notice =
          "This live artifact could not load now. Open it again in a moment.";
        const said = await save();
        expect(said).toEqual({
          failed: false,
          text: `Saved "Board". Open Artifacts in OpenWork to view it. Its query did not run: ${notice}`,
        });
        expect((await get()).previewNotice).toBe(notice);
      } finally {
        await sql`drop function app.no_token() cascade`.execute(db.kysely);
      }
    });

    test("the_publish_and_the_next_open_share_one_run", async () => {
      await save();
      expect(vmcp.calls).toHaveLength(1);
      await get();
      expect(vmcp.calls).toHaveLength(1);
    });

    test("a_notice_stands_in_for_the_page", async () => {
      await db.kysely.deleteFrom("app.mcp_policy_versions").execute();
      await save();
      const body = await get();
      expect(accepts.savedAppDetail(body)).toBe(true);
      expect(body).toMatchObject({
        html: null,
        payload: null,
        previewNotice: NOT_READY,
        view: { dataMode: "snapshot" },
      });
      expect(vmcp.calls).toEqual([]);
    });

    test("the_same_results_are_the_same_page_and_others_have_another_nonce", async () => {
      await save();
      const first = (await get()).html as string;
      expect((await get()).html).toBe(first);
      clock.advance(60_001);
      expect((await get()).html).toBe(first);
      expect(vmcp.calls).toHaveLength(2);
      clock.advance(60_001);
      vmcp.tools.set("mail_read", structured({ n: "other" }));
      const other = (await get()).html as string;
      const nonce = (html: string) => /'nonce-([0-9a-f]{64})'/.exec(html)?.[1];
      expect(nonce(other)).toBeDefined();
      expect(nonce(other)).not.toBe(nonce(first));
    });

    test("a_failed_entry_does_not_hide_the_page", async () => {
      vmcp.tools.set("mail_read", refuses(403));
      await save();
      const { html } = await get();
      expect(html).toContain(PAGE);
      expect(liveIn(html).results).toMatchObject([
        { tool: "mail_read", ok: false },
      ]);
    });

    test("a_viewer_who_is_not_the_owner_gets_a_notice_and_no_run", async () => {
      await save();
      await pin();
      vmcp.calls.length = 0;
      const other = randomUUID();
      await seedUser(db, other);
      const body = await get(other);
      expect(accepts.savedAppDetail(body)).toBe(true);
      expect(body).toMatchObject({
        html: null,
        payload: null,
        previewNotice: "Only its author can open this live artifact for now.",
      });
      expect(JSON.stringify(body)).not.toContain(PAGE);
      expect(vmcp.calls).toEqual([]);
    });

    test("a_workspace_or_a_cookie_session_runs_nothing", async () => {
      await save();
      vmcp.calls.length = 0;
      clock.advance(60_001);
      const notice = {
        html: null,
        payload: null,
        previewNotice: "Open this artifact in the desktop app.",
      };
      expect(await get(owner, "workspace")).toMatchObject(notice);

      const { cookie } = await runLogin(ctx.app, ctx.idp, {
        host: PUBLIC,
        sub: U1,
      });
      const id = (await rowOf())?.id ?? "";
      await db.kysely
        .updateTable("app.artifacts")
        .set({ owner_id: U1 })
        .where("id", "=", id)
        .execute();
      const r = await request(app, "GET", `/v1/apps/${id}`, {
        host: PUBLIC,
        cookie: cookie ?? "",
      });
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject(notice);
      expect(vmcp.calls).toEqual([]);
    });

    test("read_artifact_shows_the_query_and_no_results", async () => {
      await save();
      const { text } = await tool("read_artifact", { title: "Board" });
      expect(text).toBe(
        `Title: Board\nDescription: none\nHTML:\n${PAGE}\nData (JSON):\nnone\nQuery (JSON):\n${STORED}`,
      );
    });
  },
  {
    idp: [
      {
        sub: U1,
        email: "u1@example.test",
        name: "U1",
        groups: ["cowork_users"],
      },
    ],
  },
);
