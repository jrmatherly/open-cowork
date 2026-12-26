import {
  accepts,
  automationRunnerNotificationSchema,
} from "@open-cowork/contract";
import { hashToken, sql, type Tx } from "@open-cowork/core";
import { forEachPostgresPair } from "@open-cowork/core/testing";
import type { Hono } from "hono";
import { beforeEach, expect, test, vi } from "vitest";
import type { AppEnv, ServerDeps } from "../deps.js";
import { createApp } from "../http/app.js";
import { mintDesktopToken } from "../mcp/tokens.js";
import {
  fakeRunner,
  inventory,
  registration,
  STOCK_CAPABILITIES,
} from "../testing/fake-runner.js";
import {
  createDesktopSessionRow,
  PUBLIC,
  seedDesktopSession,
  seedUser,
  U1,
} from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps, request } from "../testing/kit.js";
import { runnerHub } from "./hub.js";
import { listRunners, revokeRunner, runnerUpkeep } from "./registry.js";
import { REQUIRED_CAPABILITIES } from "./tokens.js";

const POLICY = { ceiling: "created", optIn: true };
const REPORT = "/v1/session-runners/sessions";
const INVENTORY = "/v1/automation-runner/inventory";
const EVENTS = "/v1/automation-runners/events";

forEachServerEngine(
  "desktop runner routes",
  ({ db, deps: kit, config, clock }) => {
    let deps: ServerDeps;
    let app: Hono<AppEnv>;
    let session: string;
    const logs: string[] = [];

    beforeEach(async () => {
      deps = {
        ...kit,
        config: { ...config, desktopRunners: true },
        log: (l) => logs.push(l),
      };
      app = createApp(deps);
      await db.kysely.deleteFrom("app.users").execute();
      await seedUser(db, U1);
      session = await createDesktopSessionRow(db, U1);
    });

    const connect = async () => {
      const runner = fakeRunner(app, session);
      expect((await runner.mint()).status).toBe(200);
      return runner;
    };
    const row = async () => {
      const [r] = await listRunners(deps, U1);
      if (r === undefined) throw new Error("no live runner");
      return r;
    };

    test("the_token_answer_is_what_the_desktop_accepts", async () => {
      const { status, body } = await fakeRunner(app, session).mint();
      expect(status).toBe(200);
      expect(accepts.runnerToken(body)).toBe(true);
      expect(body.expiresAt).toBe(clock.now() + 3_600_000);
    });

    test("a_stock_registration_is_accepted", async () => {
      await connect();
      expect((await row()).capabilities).toEqual(STOCK_CAPABILITIES);
      const { status } = await fakeRunner(app, session).mint({
        capabilities: ["computer_shell_v1", ...STOCK_CAPABILITIES],
      });
      expect(status).toBe(200);
    });

    test("a_second_live_sign_in_gets_the_refusal_the_desktop_retries_on", async () => {
      await connect();
      const second = await createDesktopSessionRow(db, U1);
      expect(await fakeRunner(app, second).mint()).toEqual({
        status: 409,
        body: { error: "automation_runner_identity_conflict" },
      });
    });

    test("a_registration_without_recovery_or_choice_is_refused", async () => {
      const runner = fakeRunner(app, session);
      for (const missing of REQUIRED_CAPABILITIES) {
        const { status, body } = await runner.mint({
          capabilities: STOCK_CAPABILITIES.filter((c) => c !== missing),
        });
        expect([status, body.error], missing).toEqual([400, "invalid_request"]);
      }
      for (const extra of ["model_attention_v1", "made_up_v1"])
        expect(
          (await runner.mint({ capabilities: [...STOCK_CAPABILITIES, extra] }))
            .status,
        ).toBe(400);
      expect((await runner.mint({ runnerId: "r".repeat(81) })).status).toBe(
        400,
      );
      expect(await listRunners(deps, U1)).toEqual([]);
    });

    test("a_registration_whose_token_would_be_too_long_connects_nothing", async () => {
      const { status } = await fakeRunner(app, session).mint({
        runnerId: "😀".repeat(80),
      });
      expect(status).toBe(400);
      for (const table of ["app.desktop_runners", "app.notifications"] as const)
        expect(
          await db.kysely
            .selectFrom(table)
            .select("id")
            .where("user_id", "=", U1)
            .execute(),
        ).toEqual([]);
    });

    test("the_token_route_is_404_with_the_switch_off", async () => {
      const runner = await connect();
      const off = createApp({ ...deps, config });
      const r = await request(off, "POST", "/v1/session-runners/token", {
        host: PUBLIC,
        bearer: session,
        body: registration(),
      });
      expect([r.status, await r.json()]).toEqual([
        404,
        { error: "feature_disabled" },
      ]);
      // A token already out dies at its next call.
      const put = await request(off, "PUT", INVENTORY, {
        host: PUBLIC,
        bearer: runner.token,
        body: inventory(),
      });
      expect(put.status).toBe(401);
    });

    test("inventory_and_the_session_report_are_stored_and_acknowledged", async () => {
      const runner = await connect();
      const inv = await runner.call("PUT", INVENTORY, inventory());
      expect(inv.status).toBe(200);
      expect(accepts.runnerInventoryAck(await inv.json())).toBe(true);
      const rep = await runner.call("PUT", REPORT, {
        access: "created",
        chosen: true,
        sessions: [],
      });
      expect(rep.status).toBe(200);
      expect(accepts.runnerSessionReportAck(await rep.json())).toBe(true);
      expect(await row()).toMatchObject({
        inventory: inventory(),
        access: "created",
        access_chosen: true,
        access_reported_at: new Date(clock.now()),
      });
    });

    test("every_session_report_answer_carries_the_policy", async () => {
      const runner = await connect();
      for (const access of ["off", "created", "all"]) {
        const r = await runner.call("PUT", REPORT, { access, sessions: [] });
        expect(await r.json()).toEqual({
          ok: true,
          updatedAt: clock.now(),
          sessionAccess: POLICY,
        });
      }
    });

    test("a_report_of_all_is_stored_as_created_and_its_sessions_are_dropped", async () => {
      const runner = await connect();
      const r = await runner.call("PUT", REPORT, {
        access: "all",
        chosen: true,
        sessions: [{ sessionId: "s1", title: "Private title" }],
      });
      expect(r.status).toBe(200);
      const stored = await row();
      expect(stored.access).toBe("created");
      expect(JSON.stringify(stored)).not.toContain("Private title");
    });

    test("an_access_report_is_audited_only_when_it_changes", async () => {
      const runner = await connect();
      for (const [access, chosen] of [
        ["off", false],
        ["off", false],
        ["created", true],
        ["created", true],
        ["off", true],
      ])
        await runner.call("PUT", REPORT, { access, chosen, sessions: [] });
      const rows = await db.kysely
        .selectFrom("app.audit_log")
        .select("after")
        .where("action", "=", "desktop_runner.access")
        .where("target_id", "=", (await row()).id)
        .orderBy("seq")
        .execute();
      expect(rows.map((r) => r.after)).toEqual([
        { access: "off", chosen: false },
        { access: "created", chosen: true },
        { access: "off", chosen: true },
      ]);
    });

    test("a_hostile_inventory_is_bounded", async () => {
      const runner = await connect();
      const [ws] = inventory().workspaces;
      for (const over of [
        { workspaces: Array(51).fill(ws) },
        { computer: { ...inventory().computer, label: "x".repeat(300) } },
        { workspaces: [{ ...ws, name: "a\u0000b" }] },
      ])
        expect(
          (await runner.call("PUT", INVENTORY, inventory(over))).status,
        ).toBe(400);
      expect((await row()).inventory).toBeNull();
    });

    test("runner_routes_answer_401_without_a_runner_token", async () => {
      await connect();
      const mcp = await mintDesktopToken(
        db,
        U1,
        await seedDesktopSession(db, U1),
        ["mcp:read"],
      );
      const command = "/v1/remote-session-commands/x";
      for (const [method, path] of [
        ["PUT", INVENTORY],
        ["PUT", REPORT],
        ["GET", "/v1/automation-runner/work"],
        ["GET", EVENTS],
        ["POST", `${command}/claim`],
        ["POST", `${command}/session`],
        ["POST", `${command}/complete`],
        ["GET", "/v1/remote-session-requests/pending"],
        ["POST", "/v1/remote-session-requests/x/claim"],
        ["POST", "/v1/remote-session-requests/x/complete"],
      ] as const)
        for (const bearer of [undefined, session, mcp.token]) {
          const r = await request(app, method, path, { host: PUBLIC, bearer });
          expect(
            [r.status, ((await r.json()) as { error: string }).error],
            path,
          ).toEqual([401, "invalid_token"]);
        }
    });

    test("a_runner_token_opens_no_other_route", async () => {
      const runner = await connect();
      for (const [method, path] of [
        ["GET", "/v1/me"],
        ["POST", "/v1/mcp/token"],
        ["POST", "/v1/session-runners/token"],
      ] as const)
        expect((await runner.call(method, path)).status, path).toBe(401);
    });

    test("a_stream_sends_only_its_own_runners_wakes", async () => {
      const mac = await connect();
      const { id } = await row();
      const other = fakeRunner(app, session);
      await other.mint({ runnerId: "desktop-runner-2" });
      const [mine, theirs] = [await mac.events(), await other.events()];
      expect(mine.header("content-type")).toBe("text/event-stream");
      expect(mine.header("cache-control")).toBe("no-store, no-transform");
      runnerHub.notify(id);
      runnerHub.notify(id);
      const sent = `${await mine.next()}${await mine.next()}`;
      const events = sent.split("\n\n").filter(Boolean);
      expect(events).toHaveLength(2);
      for (const e of events) {
        const [event, data] = e.split("\n");
        expect(event).toBe("event: remote_session_work_available");
        expect(
          automationRunnerNotificationSchema.parse(
            JSON.parse(data?.replace(/^data: /, "") ?? ""),
          ).type,
        ).toBe("remote_session_work_available");
      }
      expect(await theirs.next(50)).toBe("silent");
      await mine.cancel();
      await theirs.cancel();
    });

    test("a_stream_leaves_the_hub_when_the_computer_goes_away", async () => {
      const mac = await connect();
      const { subscribe } = runnerHub;
      const left = vi.fn();
      const spy = vi
        .spyOn(runnerHub, "subscribe")
        .mockImplementation((...args) => {
          const unsubscribe = subscribe(...args);
          return () => {
            left();
            unsubscribe();
          };
        });
      try {
        const stream = await mac.events();
        expect(left).not.toHaveBeenCalled();
        await stream.cancel();
        await vi.waitFor(() => expect(left).toHaveBeenCalledOnce());
        // A HEAD has no body to cancel, so it must not subscribe at all.
        const head = await mac.call("HEAD", EVENTS);
        expect([head.status, head.headers.get("allow")]).toEqual([405, "GET"]);
        expect(spy).toHaveBeenCalledOnce();
      } finally {
        spy.mockRestore();
      }
    });

    test("a_quiet_stream_says_something_every_25_seconds", async () => {
      const mac = await connect();
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        const stream = await mac.events();
        expect(await stream.next(50)).toBe("silent");
        vi.advanceTimersByTime(25_000);
        // A comment, which the desktop skips.
        expect(await stream.next()).toMatch(/^:.*\n\n$/);
        await stream.cancel();
        await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
      } finally {
        vi.useRealTimers();
      }
    });

    test("the_stream_needs_a_live_runner_token", async () => {
      const status = async (r: ReturnType<typeof fakeRunner>) =>
        (await r.call("GET", EVENTS)).status;
      const mac = await connect();
      const { token } = mac;
      mac.token = `${token[0] === "e" ? "f" : "e"}${token.slice(1)}`;
      expect(await status(mac)).toBe(401);
      mac.token = token;
      const off = createApp({ ...deps, config });
      expect(
        (await request(off, "GET", EVENTS, { host: PUBLIC, bearer: token }))
          .status,
      ).toBe(401);
      await db.kysely
        .updateTable("app.users")
        .set({ status: "disabled" })
        .where("id", "=", U1)
        .execute();
      expect(await status(mac)).toBe(401);
      await db.kysely
        .updateTable("app.users")
        .set({ status: "active" })
        .where("id", "=", U1)
        .execute();
      const stream = await mac.events();
      await stream.cancel();
      await db.kysely
        .updateTable("app.sessions_desktop")
        .set({ revoked_at: new Date(clock.now()) })
        .execute();
      expect(await status(mac)).toBe(401);
      await db.kysely
        .updateTable("app.sessions_desktop")
        .set({ revoked_at: null })
        .execute();
      await revokeRunner(deps, (await row()).id, "device_removed");
      expect(await status(mac)).toBe(401);
    });

    test("revoking_a_runner_closes_its_stream", async () => {
      const mac = await connect();
      const stream = await mac.events();
      await revokeRunner(deps, (await row()).id, "device_removed");
      expect(await stream.next()).toBeNull();
    });

    test("upkeep_ends_the_runners_of_a_session_that_ended", async () => {
      const mac = await connect();
      const { id } = await row();
      const stream = await mac.events();
      const kept = await createDesktopSessionRow(db, U1);
      await fakeRunner(app, kept).mint({ runnerId: "desktop-runner-2" });
      await db.kysely
        .updateTable("app.sessions_desktop")
        .set({ revoked_at: new Date(clock.now()) })
        .where("sha256", "=", hashToken(session))
        .execute();
      expect(await runnerUpkeep(deps)).toBe(1);
      expect(await runnerUpkeep(deps)).toBe(0);
      expect(await stream.next()).toBeNull();
      expect((await listRunners(deps, U1)).map((r) => r.runner_ref)).toEqual([
        "desktop-runner-2",
      ]);
      const audits = await db.kysely
        .selectFrom("app.audit_log")
        .select("after")
        .where("action", "=", "desktop_runner.revoke")
        .where("target_id", "=", id)
        .execute();
      expect(audits).toEqual([{ after: { reason: "session_ended" } }]);
      // An expired session and a deleted one leave theirs behind too.
      await db.kysely
        .updateTable("app.sessions_desktop")
        .set({ expires_at: new Date(clock.now()) })
        .where("sha256", "=", hashToken(kept))
        .execute();
      expect(await runnerUpkeep(deps)).toBe(1);
      session = await createDesktopSessionRow(db, U1);
      await connect();
      await db.kysely.deleteFrom("app.sessions_desktop").execute();
      expect(await runnerUpkeep(deps)).toBe(1);
      expect(await listRunners(deps, U1)).toEqual([]);
    });

    test("one_session_connects_at_most_four_runners", async () => {
      const mint = (n: number) =>
        fakeRunner(app, session).mint({ runnerId: `desktop-runner-${n}` });
      for (const n of [1, 2, 3, 4]) expect((await mint(n)).status).toBe(200);
      expect(await mint(5)).toEqual({
        status: 409,
        body: expect.objectContaining({ error: "too_many_runners" }),
      });
      const four = await listRunners(deps, U1);
      expect(four).toHaveLength(4);
      // One that was disconnected leaves its place to another.
      await revokeRunner(deps, four[0]?.id ?? "", "device_removed");
      expect((await mint(6)).status).toBe(200);
      expect((await mint(7)).status).toBe(409);
      // The four still refresh, and another sign-in has its own four.
      expect((await mint(6)).status).toBe(200);
      session = await createDesktopSessionRow(db, U1);
      expect((await mint(5)).status).toBe(200);
    });

    test("upkeep_deletes_tokens_dead_for_a_week", async () => {
      const runner = await connect();
      const count = async () =>
        (
          await db.kysely
            .selectFrom("app.runner_tokens")
            .select("sha256")
            .execute()
        ).length;
      const HOUR = 3_600_000;
      clock.advance(7 * 24 * HOUR);
      await runner.mint();
      expect(await runnerUpkeep(deps)).toBe(0);
      expect(await count()).toBe(2);
      clock.advance(HOUR + 1);
      expect(await runnerUpkeep(deps)).toBe(1);
      expect(await count()).toBe(1);
    });

    // Last: it reads what every call above logged.
    test("no_log_line_holds_the_token_or_the_inventory", async () => {
      expect(logs.length).toBeGreaterThan(10);
      const all = logs.join("\n");
      for (const secret of ["ocw_r_", "Studio", "Notes", "Private title"])
        expect(all).not.toContain(secret);
    });
  },
);

forEachPostgresPair("runner races on PostgreSQL", ({ a, b, config }) => {
  /** Waits until the other pool is stopped by a lock `t` holds. */
  const blocked = (t: Tx) =>
    expect
      .poll(async () => {
        const { rows } = await sql`select 1 from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`.execute(
          t,
        );
        return rows.length;
      })
      .toBe(1);

  test("a_runner_ended_as_its_computer_signs_in_again_is_audited_once", async () => {
    await seedUser(a, U1);
    const deps = makeTestDeps({
      db: b,
      config: { ...config, desktopRunners: true },
    });
    const app = createApp(deps);
    const mac = fakeRunner(app, await createDesktopSessionRow(a, U1));
    expect((await mac.mint()).status).toBe(200);
    const [old] = await listRunners(deps, U1);
    await a.kysely
      .updateTable("app.sessions_desktop")
      .set({ revoked_at: new Date() })
      .execute();
    const again = fakeRunner(app, await createDesktopSessionRow(a, U1));
    let minting: ReturnType<typeof again.mint> | undefined;
    // The upkeep pass ends the old runner while the new sign-in replaces it.
    await a.kysely.transaction().execute(async (t) => {
      await t
        .updateTable("app.desktop_runners")
        .set({ revoked_at: new Date() })
        .execute();
      minting = again.mint();
      await blocked(t);
    });
    expect((await minting)?.status).toBe(200);
    const audits = await a.kysely
      .selectFrom("app.audit_log")
      .select("after")
      .where("action", "=", "desktop_runner.revoke")
      .where("target_id", "=", old?.id ?? "")
      .execute();
    // This test's stand-in for the pass writes none.
    expect(audits).toEqual([]);
  });

  test("a_runner_revoked_as_its_stream_opens_gets_no_stream", async () => {
    await seedUser(a, U1);
    let at = Date.now();
    const deps = {
      ...makeTestDeps({ db: b, config: { ...config, desktopRunners: true } }),
      now: () => at,
    };
    const mac = fakeRunner(
      createApp(deps),
      await createDesktopSessionRow(a, U1),
    );
    expect((await mac.mint()).status).toBe(200);
    // Past a minute the token check stamps the runner's row, which the revocation holds until it commits.
    at += 61_000;
    let opening: ReturnType<typeof mac.events> | undefined;
    await a.kysely.transaction().execute(async (t) => {
      await t
        .updateTable("app.desktop_runners")
        .set({ revoked_at: new Date(at) })
        .execute();
      opening = mac.events();
      await blocked(t);
    });
    const stream = await opening;
    expect(await stream?.next()).toBeNull();
  });
});
