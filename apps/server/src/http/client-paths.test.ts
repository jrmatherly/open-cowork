import { clientCalls as readClientCalls } from "@open-cowork/contract";
import type { Hono } from "hono";
import { beforeAll, expect, test } from "vitest";
import type { AppEnv } from "../deps.js";
import { mintDesktopToken } from "../mcp/tokens.js";
import { AGENT_PATHS } from "../testing/agents.js";
import { SHELL_CAPABILITIES } from "../testing/computers.js";
import { fakeRunner } from "../testing/fake-runner.js";
import { fullFeatureApp } from "../testing/full-app.js";
import { PUBLIC, seedDesktopSession, U1 } from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { createApp } from "./app.js";

const clientCalls = readClientCalls();

// The client handles the 404 or refusal from these, at v0.18.84 (MIT client source).
const TOLERATED = new Set([
  "POST /v1/apps/:p/save", // lib/den.ts:3605, deliberate 404 feature_disabled; app-artifact.tsx:125 shows our message (the button never shows: every publish is the active revision)
  "POST /v1/apps/:p/share", // lib/den.ts:3615, deliberate 404 feature_disabled; shown only when sharingEnabled, which we send false (dashboard-apps.tsx:64)
  "GET /v1/automation-runners/presence", // lib/den.ts:3876 -> null
  "POST /v1/automations", // lib/den.ts:3915, deliberate 409 automation_desktop_disabled; openwork-automation-proposal.tsx:253 shows our message
  "PUT /v1/automations/:p/sharing", // lib/den.ts:3970, deliberate 404 feature_disabled; automation-sharing.ts:64 shows the client's own text
  "GET /v1/cloud/chats/engine/opencode2", // the base of a probe, GET …/api/agent (cloud-native-surface.tsx:49); any failure keeps the viewer our routes serve (:56). Serving it means proxying the pod's engine (D44)
  "POST /v1/cloud/instance/retry", // lib/den.ts:3662, falls back to GET /v1/cloud/instance (unserved)
  "GET /v1/computer-terminals", // lib/den.ts:3007, deliberate 404 feature_disabled, as every path below it (D94): asked only with the feature `computerTerminals`, which we never send
  "GET /v1/computer-terminals/chat", // native-chat-den.ts:168 -> [], on feature_disabled only: any other 404 has the agent told to check native shells
  "POST /v1/computer-terminals/chat",
  "POST /v1/computer-terminals/client",
  "POST /v1/computer-terminals/host",
  "GET /v1/direct-downloads/microsoft-365/drive-files", // deliberate 409 direct_transfer_unsupported; drive-files.ts:401-406 throws our message as the tool's error
  "GET /v1/direct-downloads/microsoft-365/drive-files/content", // deliberate 409 direct_transfer_unsupported; drive-files.ts:401-406 throws our message as the tool's error
  "POST /v1/direct-uploads/microsoft-365/drive-upload-sessions", // deliberate 409 direct_transfer_unsupported; drive-files.ts:401-406 throws our message as the tool's error
  "PUT /v1/direct-uploads/microsoft-365/drive-upload-sessions/content", // deliberate 409 direct_transfer_unsupported; drive-files.ts:815-820 throws our message as the tool's error
  "POST /v1/direct-uploads/microsoft-365/mail-drafts", // deliberate 409 direct_transfer_unsupported; cloud-uploads.ts:332-338 throws our message after its own prefix
  "POST /v1/direct-uploads/slack/files", // deliberate 409 direct_transfer_unsupported; cloud-uploads.ts:332-338 throws our message as the tool's error
  "GET /v1/inference-providers/inventory/events", // opencode-plugin inventory-events.ts:225-226: a 404 not "organization_not_found" ends the stream; plugin.ts:491 still polls
  "POST /v1/mcp-connections", // lib/den.ts:4715, deliberate 404 feature_disabled; the client shows our message
  "GET /v1/mcp-connections/access-requests", // lib/den.ts:4677 -> null
  "POST /v1/mcp-connections/discover", // lib/den.ts:4701, deliberate 404 feature_disabled; add-library-item-page.tsx:387-388,478 shows the client's own "couldn't check this server"
  "GET /v1/me/activation", // lib/den.ts:3470 -> null
  "POST /v1/me/activation/events", // lib/den.ts:3479 -> null
  "GET /v1/org/auto-router/connect", // cloud-provider-sync.ts:570,472 allowUnavailableResource
  "GET /v1/org/inventory-revision", // lib/den.ts:4857 -> null, never skips a refresh; D35: a revision of skills alone would hide model changes for 15 minutes
  "GET /v1/personal-agents/:p/standing-chat/files/:p/preview", // lib/den.ts:4244 -> null
  "POST /v1/plugins", // lib/den.ts:4924, one skill is created; any other kind is a deliberate 404 feature_disabled and the client shows our message
  "POST /v1/remote-devices", // lib/den.ts:3510, deliberate 404 feature_disabled; the client shows our message
  "GET /v1/resources", // desktop-cloud-sync.ts:108 throws; extensions-store.ts:382-385 catches it, uses the last sync. Not served (D77): an empty snapshot would queue a "removed" change for every org provider in the member's workspace
  "POST /v1/shared-automations/:p/copy", // lib/den.ts:3982, deliberate 404 feature_disabled; automation-sharing.ts:64 shows the client's own text
]);

// Known gaps: Den features this server does not offer. How the desktop takes each 404 is not
// traced unless noted. Serving one moves it out of this list; the test says when.
const UNSERVED = new Set([
  "POST /api/auth/email-otp/send-verification-otp", // sign-in is Pocket ID OIDC; no email OTP
  "POST /api/auth/email-otp/verify-email",
  "POST /api/auth/sign-in/email", // email sign-in is not offered; Pocket ID only
  "POST /v1/automation-runners/token",
  "POST /v1/automation-runs/:p/claim",
  "POST /v1/automation-runs/:p/complete",
  "POST /v1/automation-runs/:p/events",
  "POST /v1/automation-runs/:p/heartbeat",
  "GET /v1/billing/web",
  "GET /v1/cloud-coding",
  "POST /v1/cloud-coding/admin-requests",
  "GET /v1/cloud-coding/approvals",
  "GET /v1/cloud-coding/approvals/:p",
  "POST /v1/cloud-coding/approvals/:p/decision",
  "POST /v1/cloud-coding/gateway/release",
  "POST /v1/cloud-coding/github/link/start",
  "GET /v1/cloud/artifacts/:p/:p", // made by the cloud engine, which we don't serve
  "POST /v1/cloud/artifacts/:p/:p/call",
  "POST /v1/cloud/chats/:p/computer/file", // files on a chat's bound computer; we serve no binding
  "POST /v1/cloud/chats/:p/computer/file/bytes",
  "GET /v1/cloud/instance",
  "POST /v1/cloud/instance/update",
  "POST /v1/computer-commands/:p/file", // a Cloud chat's file preview; we never assign one
  "POST /v1/computer-sources/computers/:p/authorize", // registered virtual computers: not built (plan 7 C17)
  "PUT /v1/computers/:p/access", // registered virtual computers: not built (plan 7 C17)
  "POST /v1/computers/:p/authorize", // registered virtual computers: not built (plan 7 C17)
  "POST /v1/config-objects/:p/delete",
  "GET /v1/config-objects/:p/versions/latest", // asked only when config-objects lacks the text (use-library-cloud.ts:152); ours has it
  "POST /v1/inference-providers",
  "GET /v1/inference-providers/:p/connect",
  "GET /v1/inference-providers/:p/credential-sets",
  "PATCH /v1/inference-providers/:p/credential-sets/:p",
  "GET /v1/inference-providers/:p/oauth/start",
  "POST /v1/inference-providers/test-connection", // team providers, Wave 3
  "POST /v1/inference/free/credential",
  "GET /v1/install-config",
  "POST /v1/install-connect/:p",
  "GET /v1/llm-provider-catalog/:p", // team providers, Wave 3
  "GET /v1/managed-deployments/:p/runs/:p/approval-check",
  "GET /v1/marketplaces/:p/resolved",
  "GET /v1/mcp-apps",
  "GET /v1/mcp-apps/:p/public-sharing",
  "PUT /v1/mcp-apps/:p/public-sharing",
  "GET /v1/mcp-apps/:p/share-link",
  "POST /v1/mcp-connections/:p/check",
  "PUT /v1/mcp-connections/:p/my-credential",
  "PUT /v1/mcp-connections/:p/shared-credential",
  "POST /v1/mcp-connections/access-requests", // the access request queue, Wave 2
  "POST /v1/me/private-value-events",
  "POST /v1/me/private-value-fills",
  "GET /v1/org/sandbox-status",
  "GET /v1/personal-agents/:p/chat",
  "POST /v1/personal-agents/:p/requests",
  "GET /v1/personal-agents/:p/routines",
  "PUT /v1/personal-agents/:p/shared-logins/:p",
  "GET /v1/personal-agents/:p/slack-posting", // shown only for a tool slack_send_as_bot, which we have not
  "POST /v1/personal-agents/:p/slack-posting/test",
  "POST /v1/personal-agents/:p/standing-chat/apps/:p/call",
  "POST /v1/personal-agents/:p/standing-chat/apps/:p/open",
  "POST /v1/personal-agents/:p/standing-chat/desktop/action",
  "POST /v1/personal-agents/:p/standing-chat/desktop/viewer",
  "GET /v1/personal-agents/:p/standing-chat/files/:p/preview/:p",
  "DELETE /v1/plugins/:p/access/:p", // needs a grant id, and we list none
  "POST /v1/plugins/:p/mcp-connections",
  "GET /v1/plugins/:p/resolved",
  "GET /v1/remote-sessions/bound",
  "POST /v1/remote-sessions/registered", // lib/den.ts:4378; starts a task on a computer that GET /v1/sessions lists; it is not served either
  "GET /v1/remote-sessions/stream",
  "GET /v1/remote-sessions/tail/:p",
  "GET /v1/sessions",
  "GET /v1/tool-approvals",
  "POST /v1/tool-approvals/:p/decision",
  "GET /v1/workflows/:p",
]);

// A route's own refusal, whatever its status: the call reached us and the feature is not there.
const REFUSALS = new Set([
  "feature_disabled",
  "direct_transfer_unsupported",
  "automation_desktop_disabled",
]);

const SWEEP_ID: Record<string, string> = {
  // The client sends only read, send, stop and answer here (lib/den.ts:4398); any other action is unrouted.
  "POST /v1/remote-sessions/:p": "read",
  // Only `settings` is served (D77); the client posts `events` only when that says enabled.
  "GET /v1/inference/analytics/:p": "settings",
};

// The paths a desktop calls with its runner token.
const RUNNER_PATH =
  /^\/v1\/(automation-runner\/|automation-runners\/events$|session-runners\/sessions$|remote-session-(commands|requests)\/|computer-(runners|commands|sources)\/)/;

/** Each client call, signed in as `bearer` (the built-in transfers as `mcpToken` and the runner's calls as `runnerToken`, as the desktop sends them): `served` got an answer other than a refusal, `failed` one that proves nothing about the route. */
async function sweep(
  app: Hono<AppEnv>,
  bearer: string,
  mcpToken: string,
  runnerToken: string,
) {
  // Only an unrouted request reaches this handler; a route's own 404 does not.
  app.notFound((c) =>
    c.json({ error: "not_found" }, 404, { "x-unrouted": "1" }),
  );
  const served = new Set<string>();
  const failed: string[] = [];
  for (const call of clientCalls) {
    const [method = "", path = ""] = call.split(" ");
    const id = SWEEP_ID[call] ?? "x";
    const r = await request(app, method, path.replaceAll(":p", id), {
      host: PUBLIC,
      ...(path.startsWith("/v1/") && {
        bearer: path.startsWith("/v1/direct-")
          ? mcpToken
          : RUNNER_PATH.test(path)
            ? runnerToken
            : bearer,
      }),
    });
    // The event stream never ends by itself.
    if (r.headers.get("content-type") === "text/event-stream") {
      await r.body?.cancel();
      served.add(call);
      continue;
    }
    // Better Auth answers every /api/auth/* path, with a 404 for one it lacks.
    const unrouted =
      r.headers.get("x-unrouted") === "1" ||
      (path.startsWith("/api/auth/") && r.status === 404);
    if ([401, 403, 429].includes(r.status) || r.status >= 500) {
      failed.push(`${call} ${r.status}`);
    }
    const body = (await r.json().catch(() => null)) as {
      error?: string;
    } | null;
    if (!unrouted && !REFUSALS.has(body?.error ?? "")) served.add(call);
  }
  return { served, failed };
}

forEachServerEngine(
  "client paths",
  (ctx) => {
    let served: Set<string>;
    let failed: string[];
    beforeAll(async () => {
      const { app, bearer } = await fullFeatureApp(ctx);
      const { token } = await mintDesktopToken(
        ctx.db,
        U1,
        await seedDesktopSession(ctx.db, U1),
        ["mcp:read"],
      );
      const runner = fakeRunner(app, bearer);
      await runner.mint({ capabilities: SHELL_CAPABILITIES });
      ({ served, failed } = await sweep(app, bearer, token, runner.token));
    });

    test("no swept call is refused for its session or rate, or fails", () => {
      expect(failed).toEqual([]);
    });

    test("every path the desktop calls is served, tolerated or a known gap", () => {
      const listed = [...TOLERATED, ...UNSERVED];
      expect({
        unanswered: [...clientCalls].filter(
          (c) => !served.has(c) && !TOLERATED.has(c) && !UNSERVED.has(c),
        ),
        nowServed: listed.filter((c) => served.has(c)),
        noLongerCalled: listed.filter((c) => !clientCalls.has(c)),
      }).toEqual({ unanswered: [], nowServed: [], noLongerCalled: [] });
    });

    test("registered_is_unserved", () => {
      const call = "POST /v1/remote-sessions/registered";
      expect({ listed: UNSERVED.has(call), served: served.has(call) }).toEqual({
        listed: true,
        served: false,
      });
    });

    test("the_session_runner_paths_are_served", () => {
      const calls = [
        "GET /v1/automation-runner/work",
        "GET /v1/automation-runners/events",
        "PUT /v1/automation-runner/inventory",
        "PUT /v1/session-runners/sessions",
        "POST /v1/session-runners/token",
        "POST /v1/remote-session-commands/:p/claim",
        "POST /v1/remote-session-commands/:p/complete",
        "POST /v1/remote-session-commands/:p/session",
        "GET /v1/remote-session-requests/pending",
        "POST /v1/remote-session-requests/:p/claim",
        "POST /v1/remote-session-requests/:p/complete",
      ];
      expect(calls.filter((c) => !served.has(c))).toEqual([]);
    });

    test("the_picker_and_live_sync_paths_stay_unserved", () => {
      const calls = [
        "GET /v1/sessions",
        "GET /v1/remote-sessions/bound",
        "GET /v1/remote-sessions/stream",
        "GET /v1/remote-sessions/tail/:p",
      ];
      expect(calls.filter((c) => !UNSERVED.has(c) || served.has(c))).toEqual(
        [],
      );
    });

    test("the runner-only run paths stay unserved", async () => {
      const app = createApp(ctx.deps);
      app.notFound((c) =>
        c.json({ error: "not_found" }, 404, { "x-unrouted": "1" }),
      );
      for (const op of ["claim", "complete", "events", "heartbeat"]) {
        expect(UNSERVED.has(`POST /v1/automation-runs/:p/${op}`)).toBe(true);
        const r = await request(app, "POST", `/v1/automation-runs/x/${op}`);
        expect(r.headers.get("x-unrouted")).toBe("1");
      }
    });

    test("the 27 agent paths are served and the rest stay known gaps", () => {
      // The 27th is GET /v1/org with personalAgents (routes/org.test.ts).
      const gaps = [
        "GET /v1/personal-agents/:p/chat",
        "POST /v1/personal-agents/:p/requests",
        "GET /v1/personal-agents/:p/routines",
        "PUT /v1/personal-agents/:p/shared-logins/:p",
        "POST /v1/personal-agents/:p/standing-chat/apps/:p/call",
        "POST /v1/personal-agents/:p/standing-chat/apps/:p/open",
        "POST /v1/personal-agents/:p/standing-chat/desktop/action",
        "POST /v1/personal-agents/:p/standing-chat/desktop/viewer",
        "GET /v1/personal-agents/:p/standing-chat/files/:p/preview/:p",
        "GET /v1/sessions",
        "GET /v1/tool-approvals",
      ];
      // A newly served path must join AGENT_PATHS, so a_stranger_gets_404_on_every_route covers it.
      expect(
        [...clientCalls]
          .filter((c) => c.split(" ")[1]?.startsWith("/v1/personal-agents"))
          .filter((c) => !UNSERVED.has(c) && !TOLERATED.has(c))
          .sort(),
      ).toEqual([...AGENT_PATHS].sort());
      expect(gaps.filter((c) => !UNSERVED.has(c) && !TOLERATED.has(c))).toEqual(
        [],
      );
    });
  },
  {
    idp: [{ sub: U1, email: "a@x.test", name: "A", groups: ["cowork_users"] }],
  },
);
