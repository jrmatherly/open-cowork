import { randomUUID } from "node:crypto";
import {
  type ComputerSharingSettings,
  type ComputerToolCall,
  computerExecutionSchema,
  queueExecutor,
  refusal,
  runIncomingAssignment,
} from "@open-cowork/contract";
import type { Hono } from "hono";
import { beforeEach, expect, test } from "vitest";
import type { AppEnv } from "../deps.js";
import { createApp } from "../http/app.js";
import { SHELL_CAPABILITIES } from "../testing/computers.js";
import { fakeRunner } from "../testing/fake-runner.js";
import {
  createDesktopSessionRow,
  PUBLIC,
  seedUser,
  U1,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";

const FOLDER = "/Users/a/Projects";
const CALL: ComputerToolCall = {
  tool: "shell",
  input: { command: "echo ocw-e2e", cwd: FOLDER },
};
/** What the target's sandbox answers, and so what the source's chat must get. */
const RESULT = {
  content: [{ type: "text" as const, text: "ocw-e2e\n" }],
  metadata: { sandbox: true as const, truncated: false, exitCode: 0 },
};

/** Both ends are the client's own code; only the sandbox and the network are ours. */
forEachServerEngine("computers end to end", ({ db, deps, config }) => {
  let app: Hono<AppEnv>;
  let source: Awaited<ReturnType<typeof signIn>>;
  let target: Awaited<ReturnType<typeof signIn>>;
  let settings: ComputerSharingSettings;
  let ran: ComputerToolCall[];

  const answered = async (r: Response) => {
    const body = await r.json();
    expect(r.status, JSON.stringify(body)).toBe(200);
    // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
    return body as any;
  };
  /** A Mac signs in, takes a runner token and reports itself. */
  const signIn = async (label: string) => {
    const session = await createDesktopSessionRow(db, U1);
    const runner = fakeRunner(app, session);
    const runnerId = `mac-${randomUUID()}`;
    await runner.mint({ runnerId, capabilities: SHELL_CAPABILITIES });
    const { device } = await answered(
      await request(app, "PUT", "/v1/remote-devices/this-computer", {
        host: PUBLIC,
        bearer: session,
        body: {
          installId: runnerId,
          label,
          platform: "darwin",
          appVersion: "0.18.82",
        },
      }),
    );
    return {
      id: device.id as string,
      label,
      ask: async (method: string, path: string, body?: unknown) =>
        answered(await runner.call(method, path, body)),
    };
  };

  beforeEach(async () => {
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    app = createApp({
      ...deps,
      config: { ...config, computers: true, desktopRunners: true },
    });
    source = await signIn("Laptop");
    target = await signIn("Studio");
    settings = {
      enabled: true,
      folders: [{ path: FOLDER, access: "read" }],
      sources: [{ kind: "computer", id: source.id }],
    };
    ran = [];
    await target.ask("PUT", "/v1/computer-runners/access", {
      choice: "allow",
      grants: [
        { source: settings.sources[0], folders: [FOLDER], writableFolders: [] },
      ],
    });
    // It takes work from its first poll on.
    await target.ask("GET", "/v1/computer-runners/commands");
  });

  /** What the source's chat gets for `CALL`. */
  const runFromSource = () =>
    queueExecutor.run(
      {
        id: target.id,
        label: target.label,
        call: CALL,
        signal: AbortSignal.timeout(10_000),
      },
      {
        queue: {
          enqueue: async (id, call) =>
            computerExecutionSchema.parse(
              await source.ask(
                "POST",
                `/v1/computer-sources/computers/${id}/commands`,
                { call, waitMs: 0 },
              ),
            ),
          follow: async (id) =>
            computerExecutionSchema.parse(
              await source.ask(
                "GET",
                `/v1/computer-sources/commands/${id}?waitMs=5000`,
              ),
            ),
        },
      },
    );
  /** The target's next poll, and the one command it brings. */
  const runOnTarget = async () => {
    const { items } = await target.ask(
      "GET",
      "/v1/computer-runners/commands?waitMs=5000",
    );
    expect(items).toHaveLength(1);
    const command = `/v1/computer-commands/${items[0].id}`;
    const { assignment } = await target.ask("POST", `${command}/claim`);
    const result = await runIncomingAssignment(
      assignment,
      settings,
      {
        run: async (call) => {
          ran.push(call);
          return RESULT;
        },
      },
      AbortSignal.timeout(10_000),
    );
    await target.ask("POST", `${command}/complete`, result);
  };
  const stored = () =>
    db.kysely
      .selectFrom("app.computer_commands")
      .select(["status", "call_json", "result_json"])
      .execute();

  test("the_clients_own_source_and_target_complete_a_command_through_our_routes", async () => {
    const [result] = await Promise.all([runFromSource(), runOnTarget()]);
    expect(result).toEqual(RESULT);
    expect(ran).toEqual([CALL]);
    expect(await stored()).toEqual([
      { status: "done", call_json: null, result_json: null },
    ]);
    const audits = await db.kysely
      .selectFrom("app.audit_log")
      .select("action")
      .where("action", "like", "computer_command.%")
      .where("target_id", "=", target.id)
      .orderBy("seq")
      .execute();
    expect(audits.map((a) => a.action)).toEqual([
      "computer_command.queued",
      "computer_command.finished",
    ]);
  });

  test("a_target_that_shares_something_else_by_now_refuses_and_the_source_reads_why", async () => {
    settings.folders.push({ path: "/Users/a/more", access: "read" });
    const [result] = await Promise.allSettled([runFromSource(), runOnTarget()]);
    expect(result).toMatchObject({
      status: "rejected",
      reason: { message: refusal("folder_not_shared", target).message },
    });
    expect(ran).toEqual([]);
    expect(await stored()).toMatchObject([
      { status: "refused", call_json: null },
    ]);
  });
});
