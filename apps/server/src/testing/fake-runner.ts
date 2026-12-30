import { setTimeout as sleep } from "node:timers/promises";
import type { Hono } from "hono";
import type { AppEnv } from "../deps.js";
import { PUBLIC } from "./identity.js";
import { request } from "./kit.js";

/** What a stock 0.18.82 desktop registers with first (measured). */
export const STOCK_CAPABILITIES = [
  "remote_session_v1",
  "remote_session_control_v1",
  "remote_session_recovery_v1",
  "remote_session_answer_v1",
  "remote_session_access_v1",
  "remote_session_choice_v1",
  "remote_session_only_v1",
];

/** What it registers with first once automations are on (the client's automation-runner-capabilities.ts). */
export const AUTOMATION_CAPABILITIES = [
  "model_attention_v1",
  ...STOCK_CAPABILITIES.filter((c) => c !== "remote_session_only_v1"),
];

export const registration = (over: Record<string, unknown> = {}) => ({
  runnerId: "desktop-runner-1",
  protocolVersion: 1,
  supportedExecutionTargets: ["desktop"],
  capabilities: STOCK_CAPABILITIES,
  appVersion: "0.18.82",
  platform: "darwin",
  concurrency: 1,
  ...over,
});

export const inventory = (over: Record<string, unknown> = {}) => ({
  computer: { label: "Studio", platform: "darwin", appVersion: "0.18.82" },
  workspaces: [
    {
      workspaceId: "ws_1",
      name: "Notes",
      active: true,
      engine: "v2",
      defaultModel: null,
      models: [
        { providerId: "lpr_ocw_llms", modelId: "m1", name: "Model One" },
      ],
    },
  ],
  ...over,
});

/** Plays the desktop: `session` is its sign-in's bearer, and `token` the runner token it minted last. */
export function fakeRunner(app: Hono<AppEnv>, session: string) {
  const runner = {
    session,
    token: "",
    mint: async (
      over: Record<string, unknown> = {},
      route = "/v1/session-runners/token",
    ) => {
      const r = await request(app, "POST", route, {
        host: PUBLIC,
        bearer: session,
        body: registration(over),
      });
      const body = (await r.json()) as {
        token?: string;
        expiresAt?: number;
        error?: string;
      };
      if (body.token !== undefined) runner.token = body.token;
      return { status: r.status, body };
    },
    /** As a desktop does once its server has automations on. */
    mintForAutomations: (over: Record<string, unknown> = {}) =>
      runner.mint(
        { capabilities: AUTOMATION_CAPABILITIES, ...over },
        "/v1/automation-runners/token",
      ),
    call: (method: string, path: string, body?: unknown) =>
      request(app, method, path, { host: PUBLIC, bearer: runner.token, body }),
    /** Opens the event stream. */
    events: async () => {
      const r = await runner.call("GET", "/v1/automation-runners/events");
      if (r.status !== 200 || r.body === null)
        throw new Error(`events answered ${r.status}`);
      const reader = r.body.getReader();
      let reading: Promise<string | null> | undefined;
      return {
        header: (name: string) => r.headers.get(name),
        /** The next text sent, null once the stream has ended, or "silent" after `ms` without either. */
        next: async (ms = 1_000): Promise<string | null> => {
          reading ??= reader
            .read()
            .then((x) => (x.done ? null : new TextDecoder().decode(x.value)));
          const got = await Promise.race([reading, sleep(ms, "silent")]);
          if (got !== "silent") reading = undefined;
          return got;
        },
        cancel: () => reader.cancel(),
      };
    },
  };
  return runner;
}
