import { accepts } from "@open-cowork/contract";
import type { Hono } from "hono";
import { beforeEach, expect, test } from "vitest";
import type { AppEnv } from "../deps.js";
import { createApp } from "../http/app.js";
import { mintDesktopToken } from "../mcp/tokens.js";
import { SHELL_CAPABILITIES, seedComputer } from "../testing/computers.js";
import { fakeRunner, STOCK_CAPABILITIES } from "../testing/fake-runner.js";
import {
  createDesktopSessionRow,
  PUBLIC,
  seedUser,
  sessionRow,
  U1,
  U2,
} from "../testing/identity.js";
import {
  forEachServerEngine,
  type RequestInit,
  request,
} from "../testing/kit.js";
import { runLogin } from "../testing/mock-idp.js";

const REPORT = {
  installId: "desktop-runner-1",
  machineKey: "a".repeat(64),
  label: "Studio",
  platform: "darwin",
  appVersion: "0.18.82",
  osVersion: "27.3",
  arch: "arm64",
  computerUse: null,
};
const THIS = "/v1/remote-devices/this-computer";
const ACCESS = "/v1/computer-runners/access";
const SOURCES = "/v1/computer-sources/computers";
const RUNNER_ROUTES = [
  ["PUT", ACCESS],
  ["GET", ACCESS],
  ["GET", SOURCES],
  ["POST", `${SOURCES}/x/commands`],
  ["GET", "/v1/computer-sources/commands/x"],
  ["GET", "/v1/computer-runners/commands"],
  ["POST", "/v1/computer-commands/x/claim"],
  ["POST", "/v1/computer-commands/x/complete"],
] as const;

forEachServerEngine(
  "computer routes",
  ({ db, deps, config, idp, clock }) => {
    let app: Hono<AppEnv>;
    let bearer: string;

    const appWith = (computers: boolean, desktopRunners = true) =>
      createApp({ ...deps, config: { ...config, computers, desktopRunners } });
    type Answer = {
      status: number;
      // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
      body: any;
    };
    const call = async (
      method: string,
      path: string,
      init: RequestInit = {},
      on = app,
    ): Promise<Answer> => {
      const r = await request(on, method, path, {
        host: PUBLIC,
        ...(init.cookie === undefined && { bearer }),
        ...init,
      });
      return { status: r.status, body: await r.json() };
    };
    const report = async (over: Record<string, unknown> = {}, as = bearer) =>
      (await call("PUT", THIS, { bearer: as, body: { ...REPORT, ...over } }))
        .body.device;

    beforeEach(async () => {
      await db.kysely.deleteFrom("app.users").execute();
      await seedUser(db, U1);
      app = appWith(true);
      bearer = await createDesktopSessionRow(db, U1);
    });

    test("a_mac_not_seen_for_10_minutes_reads_offline", async () => {
      const { id } = await report();
      clock.advance(10 * 60_000 + 1);
      const { body } = await call("GET", `/v1/remote-devices/${id}`);
      expect(body.device.availability).toBe("offline");
    });

    test("the_desktop_accepts_every_device_answer", async () => {
      const made = await call("PUT", THIS, { body: REPORT });
      expect(made.status).toBe(200);
      expect(accepts.remoteDeviceReport(made.body)).toBe(true);
      const { id } = made.body.device;
      expect(made.body.device).toMatchObject({
        label: "Studio",
        availability: "online",
        disconnectedAt: null,
      });

      const list = await call("GET", "/v1/remote-devices");
      expect(accepts.remoteDevices(list.body)).toBe(true);
      expect(list.body.devices).toEqual([made.body.device]);

      const detail = await call("GET", `/v1/remote-devices/${id}`);
      expect(accepts.remoteDeviceDetail(detail.body)).toBe(true);

      const renamed = await call("PATCH", `/v1/remote-devices/${id}`, {
        body: { label: "Desk" },
      });
      expect(accepts.remoteDevice(renamed.body)).toBe(true);
      expect(renamed.body.device.label).toBe("Desk");

      const computers = await call("GET", "/v1/computers");
      expect(accepts.computerList(computers.body)).toBe(true);
      expect(computers.body.computers).toMatchObject([
        { id, label: "Desk", state: "online", access: null },
      ]);

      const elsewhere = await createDesktopSessionRow(db, U1);
      const cut = await call("POST", `/v1/remote-devices/${id}/disconnect`, {
        bearer: elsewhere,
      });
      expect(accepts.remoteDeviceDisconnect(cut.body)).toBe(true);
      expect(cut.body).toMatchObject({
        signedOut: true,
        device: { canDisconnect: false, availability: "offline" },
      });
      // That Mac's sign-in has ended.
      expect((await call("GET", "/v1/me")).status).toBe(401);

      expect(
        await call("DELETE", `/v1/remote-devices/${id}`, { bearer: elsewhere }),
      ).toEqual({ status: 200, body: { ok: true } });
      expect(
        (await call("GET", "/v1/remote-devices", { bearer: elsewhere })).body,
      ).toEqual({ devices: [] });
    });

    test("off_or_not_a_desktop_keeps_todays_answers", async () => {
      const { id } = await report();
      const { cookie } = await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      const workspace = await createDesktopSessionRow(db, U1, "workspace");
      const off = (message: string) => ({
        status: 404,
        body: { error: "feature_disabled", message },
      });
      for (const [on, session] of [
        [appWith(false), { bearer }],
        [appWith(true, false), { bearer }],
        [app, { bearer: workspace, env: { wsOwner: U1 } }],
        [
          app,
          { cookie: cookie as string, headers: { origin: config.publicUrl } },
        ],
      ] as const) {
        const as = (method: string, path: string, body?: unknown) =>
          call(method, path, { ...session, body }, on);
        expect(await as("GET", "/v1/remote-devices")).toEqual({
          status: 200,
          body: { devices: [] },
        });
        // The desktop's reporter stops retrying only on this code, before its body is read.
        expect(await as("PUT", THIS, {})).toEqual(
          off("Remote devices aren't available on this server."),
        );
        expect(await as("GET", "/v1/computers")).toEqual(
          off("Computers aren't available on this server."),
        );
        const one = `/v1/remote-devices/${id}`;
        for (const [method, path] of [
          ["GET", one],
          ["PATCH", one],
          ["DELETE", one],
          ["POST", `${one}/disconnect`],
        ] as const)
          expect(
            await as(method, path, method === "GET" ? undefined : {}),
          ).toMatchObject({ status: 404, body: { error: "feature_disabled" } });
      }
    });

    test("every_device_route_needs_a_session", async () => {
      for (const [method, path] of [
        ["GET", "/v1/remote-devices"],
        ["POST", "/v1/remote-devices"],
        ["PUT", THIS],
        ["GET", "/v1/remote-devices/x"],
        ["PATCH", "/v1/remote-devices/x"],
        ["DELETE", "/v1/remote-devices/x"],
        ["POST", "/v1/remote-devices/x/disconnect"],
        ["GET", "/v1/computers"],
        ["GET", "/v1/cloud/chats/computers"],
        ["GET", "/v1/cloud/chats/x/computer"],
        ["PUT", "/v1/cloud/chats/x/computer"],
      ] as const) {
        const r = await request(app, method, path, { host: PUBLIC });
        expect([method, path, r.status]).toEqual([method, path, 401]);
      }
    });

    test("a_report_with_a_bad_body_is_400", async () => {
      for (const over of [
        { installId: "short" },
        { label: "" },
        { platform: "beos" },
        { extra: 1 },
      ])
        expect(
          await call("PUT", THIS, { body: { ...REPORT, ...over } }),
        ).toMatchObject({ status: 400, body: { error: "invalid_request" } });
      const { id } = await report();
      expect(
        await call("PATCH", `/v1/remote-devices/${id}`, {
          body: { label: "x".repeat(81) },
        }),
      ).toMatchObject({ status: 400 });
    });

    test("a_nul_in_a_report_or_a_rename_is_400", async () => {
      const { id } = await report();
      const bad = { status: 400, body: { error: "invalid_request" } };
      for (const over of [
        { installId: "desktop\u0000runner" },
        { label: "a\u0000b" },
        { appVersion: "0.18\u0000" },
      ])
        expect(
          await call("PUT", THIS, { body: { ...REPORT, ...over } }),
        ).toMatchObject(bad);
      // The same for one that is not known yet, which takes the insert.
      expect(
        await call("PUT", THIS, {
          body: { ...REPORT, installId: "desktop-runner-2", label: "a\u0000b" },
        }),
      ).toMatchObject(bad);
      expect(
        await call("PATCH", `/v1/remote-devices/${id}`, {
          body: { label: "a\u0000b" },
        }),
      ).toMatchObject(bad);
    });

    test("an_unknown_device_is_404", async () => {
      for (const id of ["x", "a%00b", "00000000-0000-4000-8000-0000000000ff"])
        expect(await call("GET", `/v1/remote-devices/${id}`)).toEqual({
          status: 404,
          body: { error: "not_found" },
        });
    });

    test("this_computer_is_told_apart_by_computerId", async () => {
      const plain = await report();
      expect(plain.computerId).toBe(REPORT.installId);
      expect(plain.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(
        await report({ installId: `${REPORT.installId}:${config.org.id}` }),
      ).toEqual(plain);
    });

    const seed = (userId = U1, opts: Parameters<typeof seedComputer>[2] = {}) =>
      seedComputer(
        {
          deps: {
            ...deps,
            config: { ...config, computers: true, desktopRunners: true },
          },
          app,
        },
        userId,
        opts,
      );
    const OFF = { choice: "off", grants: [] };
    const READ = {
      call: { tool: "read", input: { path: "/Users/a/x/f" } },
      waitMs: 0,
    };
    const DONE = { status: "done", exitCode: 0, output: "", truncated: false };
    const state = async () => ({
      computers: await db.kysely
        .selectFrom("app.computers")
        .selectAll()
        .orderBy("id")
        .execute(),
      grants: await db.kysely
        .selectFrom("app.computer_grants")
        .selectAll()
        .execute(),
      commands: await db.kysely
        .selectFrom("app.computer_commands")
        .selectAll()
        .orderBy("id")
        .execute(),
    });
    const bodyFor = (method: string) => (method === "PUT" ? OFF : undefined);

    test("a_session_mcp_or_model_token_is_401_on_every_runner_route", async () => {
      const { id } = await sessionRow(db, bearer);
      const mcp = (await mintDesktopToken(db, U1, id, ["mcp:read"])).token;
      for (const as of [bearer, mcp, `ocw_k_${"a".repeat(43)}`, "x"])
        for (const [method, path] of RUNNER_ROUTES)
          expect(
            await call(method, path, { bearer: as, body: bodyFor(method) }),
          ).toMatchObject({ status: 401, body: { error: "invalid_token" } });
    });

    test("with_a_switch_off_every_runner_route_answers_feature_disabled_and_changes_no_row", async () => {
      const source = await seed();
      const mac = await seed(U1, {
        sharing: { folders: ["/Users/a/x"], sources: [source.id] },
      });
      const list = "/v1/computer-runners/commands";
      await call("GET", list, { bearer: mac.bearer });
      const commands = `${SOURCES}/${mac.id}/commands`;
      const send = async () =>
        (await call("POST", commands, { bearer: source.bearer, body: READ }))
          .body.id;
      const claimed = `/v1/computer-commands/${await send()}`;
      await call("POST", `${claimed}/claim`, { bearer: mac.bearer });
      const id = await send();
      const before = await state();
      expect(before.commands.map((c) => c.status).sort()).toEqual([
        "claimed",
        "pending",
      ]);
      // Each would answer 200 with the switches on.
      const requests = [
        ["PUT", ACCESS, mac, OFF],
        ["GET", ACCESS, mac],
        ["GET", SOURCES, source],
        ["POST", commands, source, READ],
        ["GET", `/v1/computer-sources/commands/${id}`, source],
        ["GET", list, mac],
        ["POST", `/v1/computer-commands/${id}/claim`, mac],
        ["POST", `${claimed}/complete`, mac, DONE],
      ] as const;
      expect(
        requests.map(([m, path]) => [m, path.replace(/[0-9a-f-]{36}/, "x")]),
      ).toEqual(RUNNER_ROUTES);
      for (const on of [appWith(false), appWith(true, false)])
        for (const [method, path, { bearer }, body] of requests)
          for (const as of [bearer, "x"])
            expect(
              await call(method, path, { bearer: as, body }, on),
              `${method} ${path}`,
            ).toMatchObject({
              status: 404,
              body: { error: "feature_disabled" },
            });
      expect(await state()).toEqual(before);
    });

    test("computer_terminals_are_off_whatever_the_switches_and_the_caller", async () => {
      const { bearer: runner } = await seed();
      for (const on of [appWith(true), appWith(false)])
        for (const as of [bearer, runner, "x"])
          for (const [method, path] of [
            ["GET", ""],
            ["GET", "/chat"],
            ["POST", "/chat"],
            ["POST", "/client"],
            ["POST", "/host"],
          ] as const)
            expect(
              await call(
                method,
                `/v1/computer-terminals${path}`,
                { bearer: as, body: bodyFor(method) },
                on,
              ),
              `${method} ${path}`,
            ).toMatchObject({
              status: 404,
              body: { error: "feature_disabled" },
            });
    });

    test("cloud_chats_have_no_computers_and_no_binding", async () => {
      const chats = "/v1/cloud/chats";
      const one = `${chats}/ses_${"a".repeat(32)}/computer`;
      const none = { computerId: null, label: null, folder: null };
      // A Mac of the member's own is not offered either.
      const { id } = await report();
      for (const on of [app, appWith(false)]) {
        const list = await call("GET", `${chats}/computers`, {}, on);
        expect(list).toEqual({ status: 200, body: { computers: [] } });
        expect(accepts.cloudChatComputers(list.body)).toBe(true);
        const bound = await call("GET", one, {}, on);
        expect(bound).toEqual({
          status: 200,
          body: { ...none, revision: null },
        });
        expect(accepts.cloudChatBinding(bound.body)).toBe(true);
        for (const body of [
          { computerId: null, revision: null },
          { computerId: null, revision: "none", approval: "ask" },
        ]) {
          const put = await call("PUT", one, { body }, on);
          expect(put).toEqual({
            status: 200,
            body: { ...none, revision: "none" },
          });
          expect(accepts.cloudChatBinding(put.body)).toBe(true);
        }
        for (const computerId of [id, "managed"])
          expect(
            await call(
              "PUT",
              one,
              { body: { computerId, revision: null } },
              on,
            ),
          ).toMatchObject({
            status: 403,
            body: { error: "computer_not_available" },
          });
      }
      expect(
        await call("PUT", one, { body: { computerId: null } }),
      ).toMatchObject({ status: 400, body: { error: "invalid_request" } });
    });

    test("computers_on_leaves_the_picker_routes_as_they_were", async () => {
      for (const on of [app, appWith(false)])
        for (const [method, path] of [
          ["GET", "/v1/sessions"],
          ["POST", "/v1/remote-sessions/registered"],
        ] as const)
          expect(await call(method, path, {}, on)).toEqual({
            status: 404,
            body: { error: "not_found" },
          });
    });

    test.each([
      ["a_runner_without_the_shell_capability", STOCK_CAPABILITIES, "darwin"],
      // Stock on Linux with KVM, which sends the capability.
      ["a_linux_computer", SHELL_CAPABILITIES, "linux"],
      ["a_windows_computer", SHELL_CAPABILITIES, "win32"],
    ] as const)(
      "%s_is_refused_on_target_routes_only",
      async (_name, capabilities, platform) => {
        const other = await seed(U1, {
          capabilities: [...capabilities],
          platform,
        });
        const answers = [];
        for (const [method, path] of RUNNER_ROUTES) {
          const r = await call(method, path, {
            bearer: other.bearer,
            body: bodyFor(method),
          });
          answers.push([r.status, r.body.error]);
        }
        expect(answers).toEqual([
          [403, "runner_capability_required"],
          [403, "runner_capability_required"],
          [200, undefined],
          [400, "invalid_request"],
          [404, "command_not_found"],
          [403, "runner_capability_required"],
          [403, "runner_capability_required"],
          [403, "runner_capability_required"],
        ]);
      },
    );

    test("a_disconnected_computer_comes_back_with_its_next_report", async () => {
      const mac = await seed();
      const cut = await call("POST", `/v1/remote-devices/${mac.id}/disconnect`);
      expect(cut.status).toBe(200);
      expect((await call("GET", SOURCES, { bearer: mac.bearer })).status).toBe(
        401,
      );
      // Its new sign-in's runner may call before its first report, which is what reconnects it.
      const session = await createDesktopSessionRow(db, U1);
      const runner = fakeRunner(app, session);
      await runner.mint({ runnerId: mac.runnerRef });
      expect(await call("GET", SOURCES, { bearer: runner.token })).toEqual({
        status: 409,
        body: { error: "computer_not_reported" },
      });
      await report(
        { installId: mac.runnerRef, machineKey: mac.machineKey },
        session,
      );
      expect(
        (await call("GET", SOURCES, { bearer: runner.token })).body.self.id,
      ).toBe(mac.id);
    });

    test("another_sign_in_that_mints_a_macs_id_does_not_become_it", async () => {
      const source = await seed();
      const mac = await seed(U1, {
        sharing: { folders: ["/Users/a/x"], sources: [source.id] },
      });
      const before = await state();
      const session = await createDesktopSessionRow(db, U1);
      const thief = fakeRunner(app, session);
      const capabilities = SHELL_CAPABILITIES;
      expect(
        (await thief.mint({ runnerId: mac.runnerRef, capabilities })).status,
      ).toBe(409);
      const runnerId = `${mac.runnerRef}:${config.org.id}`;
      expect((await thief.mint({ runnerId, capabilities })).status).toBe(200);
      const refused = async () => {
        for (const [method, path] of RUNNER_ROUTES)
          expect(
            await call(method, path, {
              bearer: thief.token,
              body: bodyFor(method),
            }),
          ).toEqual({ status: 409, body: { error: "computer_not_reported" } });
      };
      await refused();
      const { machineKey: _, ...keyless } = REPORT;
      for (const body of [REPORT, keyless])
        for (const installId of [mac.runnerRef, runnerId])
          expect(
            await call("PUT", THIS, {
              bearer: session,
              body: { ...body, installId },
            }),
          ).toMatchObject({
            status: 409,
            body: { error: "computer_identity_conflict" },
          });
      await refused();
      expect(await state()).toEqual(before);
    });

    test("a_mac_that_signs_in_again_while_its_old_sign_in_lives_keeps_its_row_and_shares", async () => {
      const source = await seed();
      const mac = await seed(U1, {
        sharing: { folders: ["/Users/a/x"], sources: [source.id] },
      });
      await call("PATCH", `/v1/remote-devices/${mac.id}`, {
        body: { label: "Mine" },
      });
      const session = await createDesktopSessionRow(db, U1);
      const runner = fakeRunner(app, session);
      await runner.mint({
        runnerId: `${mac.runnerRef}:${config.org.id}`,
        capabilities: SHELL_CAPABILITIES,
      });
      expect(
        await report(
          { installId: mac.runnerRef, machineKey: mac.machineKey },
          session,
        ),
      ).toMatchObject({ id: mac.id, label: "Mine" });
      const { body } = await call("GET", ACCESS, { bearer: runner.token });
      expect(body).toMatchObject({
        choice: "allow",
        grants: [{ source: { id: source.id }, folders: ["/Users/a/x"] }],
      });
      expect((await call("GET", SOURCES, { bearer: mac.bearer })).status).toBe(
        409,
      );
    });

    test("the_machine_key_is_in_no_answer", async () => {
      const device = await report();
      const { id } = device;
      expect(JSON.stringify(device)).not.toMatch(/machine_?key|a{64}/i);
      for (const path of [
        "/v1/remote-devices",
        `/v1/remote-devices/${id}`,
        "/v1/computers",
      ])
        expect(JSON.stringify((await call("GET", path)).body)).not.toMatch(
          /machine_?key|a{64}/i,
        );
    });

    test("the_desktop_accepts_the_access_and_source_list_answers", async () => {
      const source = await seed();
      const target = await seed();
      const put = await call("PUT", ACCESS, {
        bearer: target.bearer,
        body: {
          choice: "allow",
          // As a stock Mac sends it, its Cloud chats switch on too.
          grants: [
            {
              source: { kind: "computer", id: source.id },
              folders: ["/Users/a/x"],
            },
            {
              source: {
                kind: "computer",
                id: "rdv_00000000000000000000000000",
              },
              folders: ["/shared", "/Users/a/x"],
              writableFolders: ["/shared"],
            },
          ],
        },
      });
      expect(put).toEqual({ status: 200, body: { ok: true } });
      expect(accepts.computerAccessReportOk(put.body)).toBe(true);
      const got = await call("GET", ACCESS, { bearer: target.bearer });
      expect(accepts.computerRunnerAccess(got.body)).toBe(true);
      expect(got.body).toEqual({
        organizationAllows: true,
        choice: "allow",
        grants: [
          {
            source: { kind: "computer", id: source.id },
            folders: ["/Users/a/x"],
            writableFolders: [],
            revokedAt: null,
          },
        ],
      });
      const list = await call("GET", SOURCES, { bearer: source.bearer });
      expect(accepts.computerSourceList(list.body)).toBe(true);
    });

    test("the_source_list_shows_self_a_reachable_target_and_a_refused_one", async () => {
      const source = await seed();
      const open = await seed(U1, {
        sharing: {
          folders: ["/Users/a/x", "/Users/a/y"],
          writable: ["/Users/a/y"],
          sources: [source.id],
        },
      });
      const closed = await seed();
      await db.kysely
        .updateTable("app.computers")
        .set({ last_poll_at: new Date(deps.now()) })
        .where("id", "=", open.id)
        .execute();
      const { body } = await call("GET", SOURCES, { bearer: source.bearer });
      expect(body.self).toMatchObject({
        id: source.id,
        availability: "online",
        ownerMemberId: U1,
      });
      expect(
        // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
        Object.fromEntries(body.computers.map((x: any) => [x.id, x])),
      ).toMatchObject({
        [source.id]: { reach: { outcome: "allow", route: "direct" } },
        [open.id]: {
          availability: "online",
          state: "online",
          access: null,
          reach: {
            outcome: "allow",
            scope: {
              surface: "sandbox",
              folders: ["/Users/a/x", "/Users/a/y"],
              writableFolders: ["/Users/a/y"],
            },
          },
        },
        [closed.id]: {
          availability: "offline",
          state: "offline",
          reach: { outcome: "refuse", code: "computer_not_allowed" },
        },
      });
    });

    test("the_desktop_accepts_the_list_claim_and_complete_answers", async () => {
      const source = await seed();
      const target = await seed(U1, {
        sharing: { folders: ["/Users/a/x"], sources: [source.id] },
      });
      const list = () =>
        call("GET", "/v1/computer-runners/commands", { bearer: target.bearer });
      const none = await list();
      expect(none.body).toEqual({ items: [] });
      const sent = await call(
        "POST",
        `/v1/computer-sources/computers/${target.id}/commands`,
        {
          bearer: source.bearer,
          body: READ,
        },
      );
      const one = await list();
      expect(one.body.items).toMatchObject([{ id: sent.body.id }]);
      for (const { body } of [none, one])
        expect(accepts.computerCommandList(body)).toBe(true);
      const path = `/v1/computer-commands/${sent.body.id}`;
      const claimed = await call("POST", `${path}/claim`, {
        bearer: target.bearer,
      });
      expect(accepts.computerCommandClaim(claimed.body)).toBe(true);
      const done = await call("POST", `${path}/complete`, {
        bearer: target.bearer,
        body: DONE,
      });
      expect(accepts.computerCommandComplete(done.body)).toBe(true);
    });

    test("a_bad_waitMs_is_400", async () => {
      const mac = await seed();
      for (const path of [
        "/v1/computer-runners/commands",
        "/v1/computer-sources/commands/x",
      ])
        for (const waitMs of ["", "x", "-1", "1.5", "9999999"])
          expect(
            await call("GET", `${path}?waitMs=${waitMs}`, {
              bearer: mac.bearer,
            }),
          ).toMatchObject({ status: 400, body: { error: "invalid_request" } });
    });

    test("member_b_sees_none_of_member_a's_computers", async () => {
      await seedUser(db, U2);
      await seed();
      const theirs = await seed(U2);
      const { body } = await call("GET", SOURCES, { bearer: theirs.bearer });
      expect(body.computers.map((x: { id: string }) => x.id)).toEqual([
        theirs.id,
      ]);
    });

    test("a_report_over_16_grants_or_32_folders_is_400_and_a_33_folder_cloud_chats_grant_is_dropped", async () => {
      const mac = await seed();
      const folders = (n: number) =>
        Array.from({ length: n }, (_, i) => `/Users/a/f${i}`);
      const put = (grants: unknown[]) =>
        call("PUT", ACCESS, {
          bearer: mac.bearer,
          body: { choice: "allow", grants },
        });
      const grant = (
        id: string,
        folders: string[],
        writableFolders = folders,
      ) => ({
        source: { kind: "computer", id },
        folders,
        writableFolders,
      });
      const bad = { status: 400, body: { error: "invalid_request" } };
      expect(
        await put(folders(17).map((f, i) => grant(`x${i}`, [f]))),
      ).toMatchObject(bad);
      expect(await put([grant("x", folders(33))])).toMatchObject(bad);
      expect(
        await put([
          grant("rdv_00000000000000000000000000", ["/shared", ...folders(32)]),
        ]),
      ).toEqual({ status: 200, body: { ok: true } });
      expect(
        (await call("GET", ACCESS, { bearer: mac.bearer })).body.grants,
      ).toEqual([]);
    });
  },
  {
    idp: [{ sub: U1, email: "a@x.test", name: "A", groups: ["cowork_users"] }],
  },
);
