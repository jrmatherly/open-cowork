import { accepts } from "@open-cowork/contract";
import type { Hono } from "hono";
import { beforeEach, expect, test } from "vitest";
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
import { forEachServerEngine, request } from "../testing/kit.js";
import { listRunners, runnerUpkeep } from "./registry.js";
import { REQUIRED_CAPABILITIES } from "./tokens.js";

const POLICY = { ceiling: "created", optIn: true };
const REPORT = "/v1/session-runners/sessions";
const INVENTORY = "/v1/automation-runner/inventory";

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
