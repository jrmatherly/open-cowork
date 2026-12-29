import { accepts } from "@open-cowork/contract";
import type { Hono } from "hono";
import { beforeEach, expect, test } from "vitest";
import type { AppEnv } from "../deps.js";
import { createApp } from "../http/app.js";
import {
  createDesktopSessionRow,
  PUBLIC,
  seedUser,
  U1,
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

forEachServerEngine(
  "computer routes",
  ({ db, deps, config, idp }) => {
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
  },
  {
    idp: [{ sub: U1, email: "a@x.test", name: "A", groups: ["cowork_users"] }],
  },
);
