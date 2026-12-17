import { clientCalls as readClientCalls } from "@open-cowork/contract";
import type { Hono } from "hono";
import { beforeAll, expect, test } from "vitest";
import type { AppEnv } from "../deps.js";
import { fullFeatureApp } from "../testing/full-app.js";
import { PUBLIC, U1 } from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { createApp } from "./app.js";

const clientCalls = readClientCalls();

// The client handles the 404 or refusal from these, at v0.18.81 (MIT client source).
const TOLERATED = new Set([
  "GET /v1/automation-runners/presence", // lib/den.ts:3587 -> null
  "POST /v1/automations", // lib/den.ts:3626, deliberate 409 automation_desktop_disabled; openwork-automation-proposal.tsx:235 shows our message
  "PUT /v1/automations/:p/sharing", // lib/den.ts:3681, deliberate 404 feature_disabled; automation-sharing.ts:64 shows the client's own text
  "POST /v1/cloud/instance/retry", // lib/den.ts:3384, falls back to GET /v1/cloud/instance (unserved)
  "GET /v1/computers", // deliberate 404 feature_disabled; engine plugin, every prompt (sandbox-v2); caches off for 5 min on feature_disabled (computers/den.ts:31,68-71)
  "POST /v1/diagnostics/desktop-startup", // lib/den.ts:3122, unobserved: returns the status only
  "GET /v1/direct-downloads/google-workspace/drive-files/:p", // deliberate 409 direct_transfer_unsupported; drive-files.ts:401-406 throws our message as the tool's error
  "GET /v1/direct-downloads/google-workspace/drive-files/:p/content", // deliberate 409 direct_transfer_unsupported; drive-files.ts:401-406 throws our message as the tool's error
  "GET /v1/direct-downloads/microsoft-365/drive-files", // deliberate 409 direct_transfer_unsupported; drive-files.ts:401-406 throws our message as the tool's error
  "GET /v1/direct-downloads/microsoft-365/drive-files/content", // deliberate 409 direct_transfer_unsupported; drive-files.ts:401-406 throws our message as the tool's error
  "POST /v1/direct-uploads/google-workspace/drive-files", // deliberate 409 direct_transfer_unsupported; cloud-uploads.ts:332-338 throws our message after its own prefix
  "POST /v1/direct-uploads/google-workspace/drive-upload-sessions", // deliberate 409 direct_transfer_unsupported; cloud-uploads.ts:384 and drive-files.ts:401-406 throw our message as the tool's error
  "POST /v1/direct-uploads/google-workspace/gmail-drafts", // deliberate 409 direct_transfer_unsupported; cloud-uploads.ts:332-338 throws our message after its own prefix
  "POST /v1/direct-uploads/microsoft-365/drive-upload-sessions", // deliberate 409 direct_transfer_unsupported; drive-files.ts:401-406 throws our message as the tool's error
  "PUT /v1/direct-uploads/microsoft-365/drive-upload-sessions/content", // deliberate 409 direct_transfer_unsupported; drive-files.ts:815-820 throws our message as the tool's error
  "POST /v1/direct-uploads/microsoft-365/mail-drafts", // deliberate 409 direct_transfer_unsupported; cloud-uploads.ts:332-338 throws our message after its own prefix
  "POST /v1/direct-uploads/slack/files", // deliberate 409 direct_transfer_unsupported; cloud-uploads.ts:332-338 throws our message as the tool's error
  "GET /v1/inference-providers/inventory/events", // opencode-plugin inventory-events.ts:225-226: a 404 not "organization_not_found" ends the stream; plugin.ts:491 still polls
  "POST /v1/mcp-connections", // lib/den.ts:4388, deliberate 404 feature_disabled; the client shows our message
  "GET /v1/mcp-connections/access-requests", // lib/den.ts:4350 -> null
  "POST /v1/mcp-connections/discover", // lib/den.ts:4374, deliberate 404 feature_disabled; add-library-item-page.tsx:387-388,478 shows the client's own "couldn't check this server"
  "GET /v1/me/activation", // lib/den.ts:3205 -> null
  "POST /v1/me/activation/events", // lib/den.ts:3214 -> null
  "GET /v1/org/auto-router/connect", // cloud-provider-sync.ts:570,472 allowUnavailableResource
  "GET /v1/org/inventory-revision", // lib/den.ts:4530 -> null, never skips a refresh; D35: a revision of skills alone would hide model changes for 15 minutes
  "GET /v1/personal-agents/:p/standing-chat/files/:p/preview", // lib/den.ts:3955 -> null
  "POST /v1/plugins", // lib/den.ts:4597, deliberate 404 feature_disabled; the client shows our message
  "POST /v1/remote-devices", // lib/den.ts:3245, deliberate 404 feature_disabled; the client shows our message
  "PUT /v1/remote-devices/this-computer", // lib/den.ts:3269, deliberate 404 feature_disabled; device-report.ts:106,175 stops reporting
  "GET /v1/resources", // desktop-cloud-sync.ts:108 throws; extensions-store.ts:382-385 catches it, uses the last sync
  "POST /v1/session-runners/token", // automation-runner-bridge.tsx:102-105: a 404 disconnects the runner
  "POST /v1/shared-automations/:p/copy", // lib/den.ts:3693, deliberate 404 feature_disabled; automation-sharing.ts:64 shows the client's own text
]);

// Known gaps: Den features this server does not offer. How the desktop takes each 404 is not
// traced unless noted. Serving one moves it out of this list; the test says when.
const UNSERVED = new Set([
  "POST /api/auth/email-otp/send-verification-otp", // sign-in is Pocket ID OIDC; no email OTP
  "POST /api/auth/email-otp/verify-email",
  "POST /api/auth/sign-in/email", // email sign-in is not offered; Pocket ID only
  "GET /v1/apps",
  "GET /v1/apps/:p",
  "POST /v1/apps/:p/dashboard",
  "POST /v1/apps/:p/save",
  "POST /v1/apps/:p/share",
  "POST /v1/artifact-views/:p/retire",
  "PUT /v1/automation-runner/inventory",
  "GET /v1/automation-runner/work",
  "GET /v1/automation-runners/events",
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
  "GET /v1/cloud/chats", // cloud chats wait for Wave 2, with org feature "cloudChats" off
  "POST /v1/cloud/chats",
  "GET /v1/cloud/chats/:p/computer",
  "PUT /v1/cloud/chats/:p/computer",
  "GET /v1/cloud/chats/:p/live",
  "GET /v1/cloud/chats/:p/messages/:p/files/:p",
  "GET /v1/cloud/chats/:p/runs",
  "GET /v1/cloud/chats/composer",
  "GET /v1/cloud/chats/computers",
  "GET /v1/cloud/instance",
  "POST /v1/cloud/instance/update",
  "POST /v1/computer-commands/:p",
  "GET /v1/computer-runners/access",
  "PUT /v1/computer-runners/access",
  "GET /v1/computer-runners/commands",
  "GET /v1/computer-sources/computers",
  "POST /v1/computer-sources/computers/:p/authorize",
  "PUT /v1/computers/:p/access",
  "POST /v1/computers/:p/authorize",
  "POST /v1/config-objects/:p/delete",
  "POST /v1/config-objects/:p/versions",
  "GET /v1/config-objects/:p/versions/latest",
  "POST /v1/gateway/usage-limit-reset-requests",
  "POST /v1/inference-providers",
  "GET /v1/inference-providers/:p/connect",
  "GET /v1/inference-providers/:p/credential-sets",
  "PATCH /v1/inference-providers/:p/credential-sets/:p",
  "GET /v1/inference-providers/:p/oauth/start",
  "POST /v1/inference-providers/test-connection", // team providers, Wave 3
  "GET /v1/inference/analytics/:p",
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
  "GET /v1/notifications",
  "POST /v1/notifications/:p/desktop-claim",
  "POST /v1/org/feature-usage",
  "GET /v1/org/sandbox-status",
  "GET /v1/personal-agents/:p/chat",
  "POST /v1/personal-agents/:p/duplicate",
  "PUT /v1/personal-agents/:p/memory",
  "POST /v1/personal-agents/:p/memory/notes",
  "POST /v1/personal-agents/:p/requests",
  "GET /v1/personal-agents/:p/routines",
  "PUT /v1/personal-agents/:p/shared-logins/:p",
  "GET /v1/personal-agents/:p/shares",
  "DELETE /v1/personal-agents/:p/shares/:p",
  "PUT /v1/personal-agents/:p/shares/:p",
  "PUT /v1/personal-agents/:p/skills/:p",
  "POST /v1/personal-agents/:p/standing-chat/apps/:p/call",
  "POST /v1/personal-agents/:p/standing-chat/apps/:p/open",
  "POST /v1/personal-agents/:p/standing-chat/desktop/action",
  "POST /v1/personal-agents/:p/standing-chat/desktop/viewer",
  "GET /v1/personal-agents/:p/standing-chat/files/:p",
  "GET /v1/personal-agents/:p/standing-chat/files/:p/preview/:p",
  "POST /v1/personal-agents/:p/standing-chat/images",
  "GET /v1/plugins",
  "GET /v1/plugins/:p/access",
  "POST /v1/plugins/:p/access",
  "DELETE /v1/plugins/:p/access/:p",
  "POST /v1/plugins/:p/archive",
  "GET /v1/plugins/:p/config-objects",
  "POST /v1/plugins/:p/mcp-connections",
  "GET /v1/plugins/:p/resolved",
  "POST /v1/plugins/:p/restore",
  "DELETE /v1/remote-devices/:p",
  "GET /v1/remote-devices/:p",
  "PATCH /v1/remote-devices/:p",
  "POST /v1/remote-devices/:p/disconnect",
  "POST /v1/remote-session-commands/:p/claim",
  "POST /v1/remote-session-commands/:p/complete",
  "POST /v1/remote-session-commands/:p/session",
  "POST /v1/remote-session-requests/:p",
  "POST /v1/remote-session-requests/:p/complete",
  "GET /v1/remote-session-requests/pending",
  "GET /v1/remote-sessions/bound",
  "POST /v1/remote-sessions/registered", // lib/den.ts:4080; needs org feature "computers", off
  "GET /v1/remote-sessions/stream",
  "GET /v1/remote-sessions/tail/:p",
  "PUT /v1/session-runners/sessions",
  "GET /v1/sessions",
  "GET /v1/tool-approvals",
  "POST /v1/tool-approvals/:p/decision",
  "POST /v1/telemetry/ingest",
  "GET /v1/workflows/:p",
]);

// A route's own refusal, whatever its status: the call reached us and the feature is not there.
const REFUSALS = new Set([
  "feature_disabled",
  "direct_transfer_unsupported",
  "automation_desktop_disabled",
]);

// The client sends only read, send, stop and answer here (lib/den.ts:4100); any other action is unrouted.
const REMOTE_SESSION_ACTION = "POST /v1/remote-sessions/:p";

/** Each client call, signed in as `bearer`: `served` got an answer other than a refusal, `failed` one that proves nothing about the route. */
async function sweep(app: Hono<AppEnv>, bearer: string) {
  // Only an unrouted request reaches this handler; a route's own 404 does not.
  app.notFound((c) =>
    c.json({ error: "not_found" }, 404, { "x-unrouted": "1" }),
  );
  const served = new Set<string>();
  const failed: string[] = [];
  for (const call of clientCalls) {
    const [method = "", path = ""] = call.split(" ");
    const id = call === REMOTE_SESSION_ACTION ? "read" : "x";
    const r = await request(app, method, path.replaceAll(":p", id), {
      host: PUBLIC,
      ...(path.startsWith("/v1/") && { bearer }),
    });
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
      ({ served, failed } = await sweep(app, bearer));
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

    test("the 18 agent paths are served and the rest stay known gaps", () => {
      // The 18th is GET /v1/org with personalAgents (routes/org.test.ts).
      const served = [
        "GET /v1/personal-agents",
        "POST /v1/personal-agents",
        "PATCH /v1/personal-agents/:p",
        "DELETE /v1/personal-agents/:p",
        "PUT /v1/personal-agents/:p/chat",
        "GET /v1/personal-agents/:p/tools",
        "GET /v1/personal-agents/:p/memory",
        "GET /v1/personal-agents/:p/standing-chat",
        "POST /v1/personal-agents/:p/standing-chat",
        "POST /v1/personal-agents/:p/standing-chat/stop",
        "POST /v1/personal-agents/:p/routines",
        "PATCH /v1/personal-agents/:p/routines/:p",
        "POST /v1/personal-agents/:p/run",
        "GET /v1/personal-agents/:p/runs",
        "GET /v1/personal-agents/:p/runs/:p",
        "GET /v1/personal-agents/:p/requests",
        "POST /v1/personal-agents/:p/requests/:p/decision",
      ];
      const gaps = [
        "GET /v1/personal-agents/:p/chat",
        "POST /v1/personal-agents/:p/duplicate",
        "PUT /v1/personal-agents/:p/memory",
        "POST /v1/personal-agents/:p/memory/notes",
        "POST /v1/personal-agents/:p/requests",
        "GET /v1/personal-agents/:p/routines",
        "PUT /v1/personal-agents/:p/shared-logins/:p",
        "GET /v1/personal-agents/:p/shares",
        "DELETE /v1/personal-agents/:p/shares/:p",
        "PUT /v1/personal-agents/:p/shares/:p",
        "PUT /v1/personal-agents/:p/skills/:p",
        "POST /v1/personal-agents/:p/standing-chat/apps/:p/call",
        "POST /v1/personal-agents/:p/standing-chat/apps/:p/open",
        "POST /v1/personal-agents/:p/standing-chat/desktop/action",
        "POST /v1/personal-agents/:p/standing-chat/desktop/viewer",
        "GET /v1/personal-agents/:p/standing-chat/files/:p",
        "GET /v1/personal-agents/:p/standing-chat/files/:p/preview/:p",
        "POST /v1/personal-agents/:p/standing-chat/images",
        "GET /v1/sessions",
        "GET /v1/tool-approvals",
      ];
      expect(served.filter((c) => !clientCalls.has(c))).toEqual([]);
      expect(served.filter((c) => UNSERVED.has(c) || TOLERATED.has(c))).toEqual(
        [],
      );
      expect(gaps.filter((c) => !UNSERVED.has(c) && !TOLERATED.has(c))).toEqual(
        [],
      );
    });
  },
  {
    idp: [{ sub: U1, email: "a@x.test", name: "A", groups: ["cowork_users"] }],
  },
);
