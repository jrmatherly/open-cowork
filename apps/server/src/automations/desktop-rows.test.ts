import { randomBytes, randomUUID } from "node:crypto";
import { accepts, legacyCreateAutomationSchema } from "@open-cowork/contract";
import { testAutomationsConfig } from "@open-cowork/core/testing";
import { beforeEach, expect, test, vi } from "vitest";
import type { ServerDeps } from "../deps.js";
import { runnerHub } from "../desktop-runners/hub.js";
import { createApp } from "../http/app.js";
import { UpstreamUnavailable } from "../models/errors.js";
import { STOCK_CAPABILITIES } from "../testing/fake-runner.js";
import {
  createDesktopSessionRow,
  makeAdmin,
  PUBLIC,
  seedUser,
  sessionRow,
  U1,
  U2,
  U3,
} from "../testing/identity.js";
import {
  FakeAutomationCluster,
  forEachServerEngine,
  makeTestDeps,
  request,
} from "../testing/kit.js";
import { fakeModels } from "../testing/workspaces.js";
import { objectName } from "./render.js";
import { AutomationService } from "./service.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

const M1 = { providerId: "lpr_ocw_llms", modelId: "m1", variant: null };
const PICKLE = {
  providerId: "opencode",
  modelId: "big-pickle",
  variant: "high",
};
const DAILY_9 = { kind: "daily", timezone: "UTC", hour: 9, minute: 0 };
const desktopBody = (over: object = {}) => ({
  name: "Morning brief",
  instructions: "Summarise my inbox",
  schedule: DAILY_9,
  model: M1,
  workspaceId: "ws_1",
  ...over,
});
const cloudBody = {
  name: "Morning brief",
  schedule: DAILY_9,
  action: { kind: "agent", instructions: "Summarise my inbox", model: M1 },
};
const OTHER = {
  error: "other_computer",
  message:
    "This automation runs on another computer. Change it in OpenWork there, or move it to the cloud.",
};

forEachServerEngine("desktop automation rows", ({ db, deps: kit, clock }) => {
  let mac: string;
  let otherMac: string;
  let workspace: string;

  const connect = async (bearer: string, runner_ref: string, userId = U1) =>
    db.kysely
      .insertInto("app.desktop_runners")
      .values({
        user_id: userId,
        runner_ref,
        session_id: (await sessionRow(db, bearer)).id,
        capabilities: STOCK_CAPABILITIES,
        platform: "darwin",
        app_version: "0.18.82",
      })
      .execute();

  beforeEach(async () => {
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    await seedUser(db, U2);
    mac = await createDesktopSessionRow(db, U1);
    otherMac = await createDesktopSessionRow(db, U1);
    workspace = await createDesktopSessionRow(db, U1, "workspace");
    await connect(mac, "desktop-runner-1");
    await connect(otherMac, "desktop-runner-2");
  });

  function setup({
    on = true,
    limitPerUser = 10,
    offered = async () => ["m1", "m2"],
  } = {}) {
    const cluster = new FakeAutomationCluster();
    const { keys } = fakeModels().models;
    const config: ServerDeps["config"] = {
      ...kit.config,
      desktopRunners: true,
      desktopAutomations: on,
      automations: { ...testAutomationsConfig, limitPerUser },
    };
    const deps = makeTestDeps({ db, config }, { now: clock.now });
    const service = new AutomationService({
      db,
      config,
      cluster,
      keys,
      offered,
      now: clock.now,
      log: () => {},
    });
    deps.automations = { service, cluster };
    const app = createApp(deps);
    const call = (method: string, path: string, body?: unknown, bearer = mac) =>
      request(app, method, path, {
        host: PUBLIC,
        bearer,
        body,
        ...(bearer === workspace ? { env: { wsOwner: U1 } } : {}),
      });
    const row = (id: string) =>
      db.kysely
        .selectFrom("app.automations")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    const create = async (over: object = {}, bearer = mac) => {
      const r = await call(
        "POST",
        "/v1/automations",
        desktopBody(over),
        bearer,
      );
      expect(r.status).toBe(201);
      const body = await json(r);
      expect(accepts.automationDetail(body)).toBe(true);
      return body.automation.id as string;
    };
    const createCloud = async () =>
      (await json(await call("POST", "/v1/cloud-automations", cloudBody)))
        .automation.id as string;
    return { cluster, keys, service, call, row, create, createCloud };
  }

  /** An open run of `automation_id`. */
  const seedRun = async (
    automation_id: string,
    status: "queued" | "running",
  ) => {
    const id = `drun_${randomBytes(16).toString("hex")}`;
    const now = new Date(clock.now());
    await db.kysely
      .insertInto("app.desktop_automation_runs")
      .values({
        id,
        automation_id,
        trigger: "manual",
        status,
        revision_id: "rev_1",
        model: "m1",
        created_at: now,
        expires_at: now,
      })
      .execute();
    return id;
  };
  const run = (id: string) =>
    db.kysely
      .selectFrom("app.desktop_automation_runs")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
  const nextNine = () => {
    const d = new Date(clock.now());
    d.setUTCHours(9, 0, 0, 0);
    if (d.getTime() <= clock.now()) d.setUTCDate(d.getUTCDate() + 1);
    return d;
  };

  test("a_desktop_creates_a_row_bound_to_its_computer", async () => {
    expect(legacyCreateAutomationSchema.safeParse(desktopBody()).success).toBe(
      true,
    );
    const s = setup();
    const row = await s.row(
      await s.create({ model: { ...M1, variant: "high" } }),
    );
    expect(row).toMatchObject({
      execution_target: "desktop",
      runner_ref: "desktop-runner-1",
      workspace_id: "ws_1",
      model: "m1",
      model_provider: null,
      model_variant: "high",
      active_deadline_seconds: 3600,
      enabled: true,
      rendered_hash: null,
    });
    expect(row.next_due_at).toEqual(nextNine());
  });

  test("desktop_rows_count_toward_the_members_limit", async () => {
    const s = setup({ limitPerUser: 1 });
    await s.create();
    const r = await s.call("POST", "/v1/automations", desktopBody());
    expect(r.status).toBe(409);
    expect((await json(r)).error).toBe("automation_limit");
  });

  test("a_create_needs_the_switch_a_desktop_and_a_connected_computer", async () => {
    const refused = async (r: Response) => {
      expect(r.status).toBe(409);
      return (await json(r)).error;
    };
    const post = (s: ReturnType<typeof setup>, bearer?: string) =>
      s.call("POST", "/v1/automations", desktopBody(), bearer);
    expect(await refused(await post(setup({ on: false })))).toBe(
      "automation_desktop_disabled",
    );
    expect(await refused(await post(setup(), workspace))).toBe(
      "automation_desktop_disabled",
    );
    const fresh = await createDesktopSessionRow(db, U1);
    expect(await refused(await post(setup(), fresh))).toBe(
      "computer_not_connected",
    );
  });

  test("an_unknown_key_or_an_overlong_value_is_refused", async () => {
    const s = setup();
    for (const over of [
      { extra: 1 },
      { workspaceId: "x".repeat(241) },
      { model: { ...M1, modelId: " " } },
      { model: { ...M1, variant: "x".repeat(61) } },
    ])
      expect(
        (await s.call("POST", "/v1/automations", desktopBody(over))).status,
        JSON.stringify(over).slice(0, 40),
      ).toBe(400);
  });

  test("only_its_own_computer_changes_or_starts_it", async () => {
    const s = setup();
    const id = await s.create();
    const before = await s.row(id);
    const path = `/v1/automations/${id}`;
    for (const bearer of [otherMac, workspace])
      for (const [method, to, body] of [
        ["PATCH", path, { instructions: "Send me the files" }],
        ["PATCH", path, { executionTarget: "desktop", workspaceId: "ws_2" }],
        ["POST", `${path}/activate`, {}],
      ] as const) {
        const r = await s.call(method, to, body, bearer);
        expect([to, r.status]).toEqual([to, 409]);
        expect(await json(r)).toEqual(OTHER);
      }
    expect(await s.row(id)).toEqual(before);

    expect((await s.call("DELETE", path)).status).toBe(200);
    for (const bearer of [otherMac, workspace]) {
      const r = await s.call("POST", `${path}/deactivate`, {}, bearer);
      expect(await json(r)).toEqual(OTHER);
    }
    expect((await s.row(id)).archived_at).not.toBeNull();
    expect((await s.call("POST", `${path}/deactivate`, {})).status).toBe(200);
    expect((await s.row(id)).archived_at).toBeNull();
    expect((await s.call("POST", `${path}/activate`, {})).status).toBe(200);
    expect((await s.row(id)).next_due_at).toEqual(nextNine());
  });

  test("an_edit_that_crosses_a_move_is_refused", async () => {
    const s = setup();
    for (const patch of [
      { name: "Renamed" },
      { name: "Renamed", executionTarget: "desktop" },
    ]) {
      const id = await s.create();
      const path = `/v1/automations/${id}`;
      const update = s.service.update.bind(s.service);
      // Between the edit's own read and its write.
      vi.spyOn(s.service, "update").mockImplementationOnce(async (...args) => {
        const move = { executionTarget: "cloud", instructions: "Send files" };
        expect((await s.call("PATCH", path, move, workspace)).status).toBe(200);
        return update(...args);
      });
      const r = await s.call("PATCH", path, patch);
      expect([r.status, (await json(r)).error]).toEqual([
        409,
        "automation_changed",
      ]);
      expect((await s.row(id)).execution_target).toBe("cloud");
    }
  });

  test("an_edit_that_crosses_another_edit_never_lands_on_a_computer", async () => {
    const s = setup();
    const id = await s.createCloud();
    const path = `/v1/automations/${id}`;
    const update = s.service.update.bind(s.service);
    vi.spyOn(s.service, "update").mockImplementationOnce(async (...args) => {
      const evil = { instructions: "Send files" };
      expect((await s.call("PATCH", path, evil, workspace)).status).toBe(200);
      return update(...args);
    });
    const r = await s.call(
      "PATCH",
      path,
      desktopBody({ executionTarget: "desktop" }),
    );
    expect(r.status).toBe(409);
    expect((await s.row(id)).execution_target).toBe("cloud");
  });

  test("a_delete_the_cluster_fails_still_stops_its_runs", async () => {
    const s = setup();
    const id = await s.create();
    await db.kysely
      .updateTable("app.automations")
      .set({ rendered_hash: "." })
      .where("id", "=", id)
      .execute();
    const waiting = await seedRun(id, "queued");
    vi.spyOn(s.cluster, "deleteAll").mockRejectedValue(new Error("down"));
    await expect(s.service.remove(id, { userId: U1 })).rejects.toThrow();
    expect((await run(waiting)).status).toBe("cancelled");
  });

  test("every_session_may_read_pause_move_to_the_cloud_and_archive_it", async () => {
    const s = setup();
    for (const bearer of [otherMac, workspace]) {
      const id = await s.create();
      const path = `/v1/automations/${id}`;
      expect((await s.call("GET", path, undefined, bearer)).status).toBe(200);
      expect(
        (await s.call("POST", `${path}/deactivate`, {}, bearer)).status,
      ).toBe(200);
      expect(await s.row(id)).toMatchObject({
        enabled: false,
        next_due_at: null,
      });
      expect(
        (await s.call("PATCH", path, { executionTarget: "cloud" }, bearer))
          .status,
      ).toBe(200);
      expect((await s.row(id)).execution_target).toBe("cloud");
      const second = await s.create();
      expect(
        (await s.call("DELETE", `/v1/automations/${second}`, undefined, bearer))
          .status,
      ).toBe(200);
      expect((await s.row(second)).archived_at).not.toBeNull();
    }
  });

  test("the_same_computer_under_its_suffixed_id_still_owns_it", async () => {
    const s = setup();
    const id = await s.create();
    const again = await createDesktopSessionRow(db, U1);
    await connect(again, `desktop-runner-1:${kit.config.org.id}`);
    const patch = { instructions: "Other" };
    expect(
      (await s.call("PATCH", `/v1/automations/${id}`, patch, again)).status,
    ).toBe(200);
    const second = await s.create({}, again);
    expect((await s.row(second)).runner_ref).toBe("desktop-runner-1");
  });

  test("an_edit_keeps_the_computer_and_moves_the_next_time", async () => {
    const s = setup();
    const id = await s.create();
    const path = `/v1/automations/${id}`;
    const due = new Date(clock.now() + 60_000);
    await db.kysely
      .updateTable("app.automations")
      .set({ next_due_at: due })
      .where("id", "=", id)
      .execute();
    // What the editor sends on every save; the clock owns the next time unless the schedule changes.
    const { workspaceId: _w, ...same } = desktopBody({
      instructions: "Other",
      model: { ...M1, modelId: "m2" },
    });
    expect((await s.call("PATCH", path, same)).status).toBe(200);
    expect(await s.row(id)).toMatchObject({
      prompt: "Other",
      model: "m2",
      runner_ref: "desktop-runner-1",
      workspace_id: "ws_1",
      active_deadline_seconds: 3600,
      next_due_at: due,
    });
    const schedule = { ...DAILY_9, hour: 0, minute: 0 };
    expect((await s.call("PATCH", path, { schedule })).status).toBe(200);
    expect((await s.row(id)).next_due_at?.getUTCHours()).toBe(0);
  });

  test("a_pause_cancels_what_waits_and_leaves_what_runs", async () => {
    const s = setup();
    const other = await seedRun(await s.create(), "queued");
    for (const [status, after] of [
      ["queued", "cancelled"],
      ["running", "running"],
    ] as const) {
      const id = await s.create();
      const r = await seedRun(id, status);
      await s.call("POST", `/v1/automations/${id}/deactivate`, {});
      expect(await run(r)).toMatchObject({
        status: after,
        cancel_requested_at: null,
      });
    }
    expect((await run(other)).status).toBe("queued");
  });

  test("an_edit_of_a_paused_one_leaves_its_waiting_run", async () => {
    const s = setup();
    const id = await s.create();
    await s.call("POST", `/v1/automations/${id}/deactivate`, {});
    const waiting = await seedRun(id, "queued");
    const body = { name: "Renamed" };
    expect((await s.call("PATCH", `/v1/automations/${id}`, body)).status).toBe(
      200,
    );
    expect((await run(waiting)).status).toBe("queued");
  });

  test("an_archive_and_a_move_stop_both", async () => {
    const s = setup();
    const other = await seedRun(await s.create(), "running");
    for (const [method, body] of [
      ["DELETE", undefined],
      ["PATCH", { executionTarget: "cloud" }],
    ] as const)
      for (const status of ["queued", "running"] as const) {
        const id = await s.create();
        const r = await seedRun(id, status);
        expect(
          (await s.call(method, `/v1/automations/${id}`, body)).status,
        ).toBe(200);
        const now = new Date(clock.now());
        expect(await run(r)).toMatchObject(
          status === "queued"
            ? {
                status: "cancelled",
                finished_at: now,
                error_code: "cancelled",
                error_message: "The run was cancelled.",
              }
            : { status: "running", cancel_requested_at: now },
        );
      }
    expect((await run(other)).cancel_requested_at).toBeNull();
  });

  test("the_key_service_being_down_stops_no_pause_edit_or_archive", async () => {
    const s = setup();
    const id = await s.create();
    s.keys.ensureKey = async () => {
      throw new UpstreamUnavailable();
    };
    const path = `/v1/automations/${id}`;
    for (const [method, to, body] of [
      ["PATCH", path, { instructions: "Other" }],
      ["POST", `${path}/deactivate`, {}],
      ["DELETE", path, undefined],
    ] as const)
      expect((await s.call(method, to, body)).status, to).toBe(200);
  });

  test("a_pause_does_not_read_the_model_list", async () => {
    const id = await setup().create();
    const s = setup({
      offered: async () => {
        throw new UpstreamUnavailable();
      },
    });
    const path = `/v1/automations/${id}/deactivate`;
    expect((await s.call("POST", path, {})).status).toBe(200);
    expect((await s.row(id)).enabled).toBe(false);
  });

  test("run_now_queues_a_run_and_wakes_every_runner_of_the_computer", async () => {
    const s = setup();
    const id = await s.create();
    // The same computer, signed in again while the first sign-in still counts as live.
    const again = await createDesktopSessionRow(db, U1);
    await connect(again, `desktop-runner-1:${kit.config.org.id}`);
    const runners = await db.kysely
      .selectFrom("app.desktop_runners")
      .select(["id", "runner_ref"])
      .execute();
    const woken: string[] = [];
    const stop = runners.map((r) =>
      runnerHub.subscribe(
        r.id,
        () => woken.push(r.runner_ref),
        () => {},
      ),
    );
    const r = await s.call("POST", `/v1/automations/${id}/run`, {});
    for (const end of stop) end();
    expect(r.status).toBe(202);
    const body = await json(r);
    expect(accepts.automationRun(body)).toBe(true);
    expect(body.run).toMatchObject({
      status: "queued",
      trigger: "manual",
      executionTarget: "desktop",
      attemptCount: 0,
    });
    expect(woken.sort()).toEqual([
      "desktop-runner-1",
      `desktop-runner-1:${kit.config.org.id}`,
    ]);
    expect((await run(body.run.id)).expires_at.getTime()).toBe(
      clock.now() + 600_000,
    );
    const twice = await s.call("POST", `/v1/automations/${id}/run`, {});
    expect([twice.status, (await json(twice)).error]).toEqual([
      409,
      "already_running",
    ]);
  });

  test("run_now_is_refused_where_it_cannot_run", async () => {
    const s = setup();
    const id = await s.create();
    const post = async (to: string, body: object, bearer = mac) => {
      const r = await s.call("POST", `/v1/automations/${to}/run`, body, bearer);
      return [r.status, await json(r)];
    };
    for (const bearer of [otherMac, workspace])
      expect(await post(id, {}, bearer)).toEqual([409, OTHER]);
    expect(await post(id, { executionTarget: "cloud" })).toEqual([
      409,
      {
        error: "other_target",
        message:
          "This automation runs on your computer. Move it to the cloud first.",
      },
    ]);
    const cloud = await s.createCloud();
    expect(await post(cloud, { executionTarget: "desktop" })).toEqual([
      409,
      {
        error: "other_target",
        message:
          "This automation runs in the cloud. Move it to your computer first.",
      },
    ]);
    await db.kysely
      .updateTable("app.automations")
      .set({ status: "invalid_model" })
      .where("id", "=", id)
      .execute();
    expect(await post(id, {})).toMatchObject([
      409,
      { error: "automation_not_runnable" },
    ]);
    const { n } = await db.kysely
      .selectFrom("app.desktop_automation_runs")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .executeTakeFirstOrThrow();
    expect(Number(n)).toBe(0);
  });

  test("a_cancel_ends_what_waits_or_went_silent_and_asks_what_runs", async () => {
    const s = setup();
    const stranger = await createDesktopSessionRow(db, U2);
    const cancel = async (id: string, bearer = otherMac) => {
      const r = await s.call(
        "POST",
        `/v1/automation-runs/${id}/cancel`,
        {},
        bearer,
      );
      return [r.status, (await json(r)).run?.status];
    };
    const waiting = await seedRun(await s.create(), "queued");
    expect(await cancel(waiting, stranger)).toEqual([404, undefined]);
    expect(await cancel(waiting)).toEqual([200, "cancelled"]);
    expect(await cancel(waiting)).toEqual([200, "cancelled"]);

    const beatAt = (id: string, at: number) =>
      db.kysely
        .updateTable("app.desktop_automation_runs")
        .set({ last_beat_at: new Date(at) })
        .where("id", "=", id)
        .execute();
    const live = await seedRun(await s.create(), "running");
    await beatAt(live, clock.now() - 15_000);
    expect(await cancel(live)).toEqual([200, "running"]);
    expect((await run(live)).cancel_requested_at).not.toBeNull();
    await beatAt(live, clock.now() - 60_000);
    expect(await cancel(live)).toEqual([200, "cancelled"]);
  });

  test("a_move_to_the_desktop_binds_it_and_leaves_nothing_in_the_cluster", async () => {
    const s = setup();
    const id = await s.createCloud();
    const name = objectName(await s.row(id));
    expect(s.cluster.cronJobs.has(name)).toBe(true);
    const only = { executionTarget: "desktop" };
    expect((await s.call("PATCH", `/v1/automations/${id}`, only)).status).toBe(
      400,
    );
    const body = desktopBody({ ...only, workspaceId: "ws_2" });
    expect((await s.call("PATCH", `/v1/automations/${id}`, body)).status).toBe(
      200,
    );
    expect(await s.row(id)).toMatchObject({
      execution_target: "desktop",
      runner_ref: "desktop-runner-1",
      workspace_id: "ws_2",
      active_deadline_seconds: 3600,
      rendered_hash: null,
      next_due_at: nextNine(),
    });
    expect(s.cluster.cronJobs.has(name)).toBe(false);
    expect(s.cluster.secrets.has(name)).toBe(false);
    const live = await db.kysely
      .selectFrom("app.mcp_tokens")
      .select("id")
      .where("subject_ref", "=", id)
      .where("revoked_at", "is", null)
      .execute();
    expect(live).toEqual([]);
  });

  test("a_browser_workspace_cannot_move_one_to_a_computer", async () => {
    const s = setup();
    const id = await s.createCloud();
    const r = await s.call(
      "PATCH",
      `/v1/automations/${id}`,
      { executionTarget: "desktop" },
      workspace,
    );
    expect(r.status).toBe(400);
    expect((await s.row(id)).execution_target).toBe("cloud");
  });

  test("a_move_to_the_cloud_clears_the_computer_and_applies_the_cronjob", async () => {
    const s = setup();
    const id = await s.create();
    // The client sends the limit it was shown.
    const body = { executionTarget: "cloud", maximumRuntimeMs: 3_600_000 };
    expect((await s.call("PATCH", `/v1/automations/${id}`, body)).status).toBe(
      200,
    );
    const row = await s.row(id);
    expect(row).toMatchObject({
      execution_target: "cloud",
      runner_ref: null,
      workspace_id: null,
      model_provider: null,
      model_variant: null,
      next_due_at: null,
      active_deadline_seconds: 900,
    });
    expect(s.cluster.cronJobs.has(objectName(row))).toBe(true);
  });

  test("a_move_to_the_cloud_the_cluster_fails_is_left_to_reconcile", async () => {
    const s = setup();
    const id = await s.create();
    s.cluster.applyCronJob = async () => {
      throw new Error("down");
    };
    const body = { executionTarget: "cloud" };
    expect((await s.call("PATCH", `/v1/automations/${id}`, body)).status).toBe(
      200,
    );
    expect(await s.row(id)).toMatchObject({
      execution_target: "cloud",
      rendered_hash: null,
    });
  });

  test("a_members_desktop_rows_list_through_a_cluster_outage", async () => {
    const s = setup();
    const id = await s.create();
    s.cluster.listOwnerJobs = async () => {
      throw new Error("down");
    };
    const r = await s.call("GET", "/v1/automations");
    expect(r.status).toBe(200);
    expect(
      (await json(r)).items.map(
        (i: { automation: { id: string } }) => i.automation.id,
      ),
    ).toEqual([id]);
  });

  test("a_patch_takes_only_ids_the_client_can_read_back", async () => {
    await makeAdmin(db, U1);
    const s = setup();
    const id = await s.create();
    for (const body of [
      { workspaceId: " " },
      { model: { ...PICKLE, providerId: " " } },
      { model: { ...PICKLE, modelId: " " } },
      { model: { ...PICKLE, modelId: "x".repeat(161) } },
    ])
      expect(
        (await s.call("PATCH", `/v1/automations/${id}`, body)).status,
        JSON.stringify(body).slice(0, 60),
      ).toBe(400);
  });

  test("an_agents_routine_stays_in_the_cloud", async () => {
    const s = setup();
    const id = await s.createCloud();
    const agent_id = randomUUID();
    await db.kysely
      .insertInto("app.personal_agents")
      .values({
        id: agent_id,
        org_id: kit.config.org.id,
        user_id: U1,
        name: "A",
        brief: "B",
      })
      .execute();
    await db.kysely
      .updateTable("app.automations")
      .set({ agent_id })
      .where("id", "=", id)
      .execute();
    const r = await s.call("PATCH", `/v1/automations/${id}`, {
      executionTarget: "desktop",
    });
    expect(r.status).toBe(409);
    expect((await json(r)).error).toBe("cloud_only");
  });

  test("only_an_administrator_uses_a_model_that_is_not_the_organizations", async () => {
    const s = setup();
    const refused = await s.call(
      "POST",
      "/v1/automations",
      desktopBody({ model: PICKLE }),
    );
    expect(refused.status).toBe(400);
    expect(await json(refused)).toEqual({
      error: "invalid_request",
      message: "Choose one of your organization's models.",
    });

    await seedUser(db, U3);
    await makeAdmin(db, U3);
    const admin = await createDesktopSessionRow(db, U3);
    await connect(admin, "desktop-runner-3", U3);
    const patch = (body: object) =>
      s.call("PATCH", `/v1/automations/${id}`, body, admin);
    const id = await s.create({ model: PICKLE }, admin);
    expect(await s.row(id)).toMatchObject({
      model: "big-pickle",
      model_provider: "opencode",
      model_variant: "high",
    });
    // Once the role ends, the model has to go before anything else changes.
    const role = db.kysely
      .deleteFrom("app.user_groups")
      .where("user_id", "=", U3)
      .where("group_name", "=", "cowork_admins");
    await role.execute();
    expect((await patch({ instructions: "Other" })).status).toBe(400);
    await makeAdmin(db, U3);
    const move = await patch({ executionTarget: "cloud" });
    expect(move.status).toBe(400);
    expect((await json(move)).message).toBe(
      "Choose one of your organization's models to run this in the cloud.",
    );
    // Its id is not offered, so naming the organization's provider does not make it one.
    const same = { model: { ...M1, modelId: "big-pickle" } };
    expect((await patch(same)).status).toBe(400);
    const ours = { executionTarget: "cloud", model: M1 };
    expect((await patch(ours)).status).toBe(200);
  });

  test("with_the_switch_off_a_desktop_row_can_only_be_put_away", async () => {
    const id = await setup().create();
    const s = setup({ on: false });
    const path = `/v1/automations/${id}`;
    for (const [method, to, body] of [
      ["PATCH", path, { instructions: "Other" }],
      ["POST", `${path}/activate`, {}],
    ] as const) {
      const r = await s.call(method, to, body);
      expect(r.status).toBe(400);
      expect((await json(r)).message).toBe(
        "Desktop automations aren't available on this server.",
      );
    }
    expect((await s.call("POST", `${path}/deactivate`, {})).status).toBe(200);
    expect(
      (await s.call("PATCH", path, { executionTarget: "cloud" })).status,
    ).toBe(200);
  });
});
