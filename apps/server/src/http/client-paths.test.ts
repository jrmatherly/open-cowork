import { clientCalls as readClientCalls } from "@open-cowork/contract";
import { expect, test } from "vitest";
import { forEachServerEngine, request } from "../testing/kit.js";
import { createApp } from "./app.js";

const clientCalls = readClientCalls();

// The client handles a 404 from these, at v0.18.79 (MIT client source).
const TOLERATED = new Set([
  "GET /v1/automation-runners/presence", // lib/den.ts:3471 -> null
  "GET /v1/computers", // devices-view.tsx:118-119, only with org feature "computers", off: not in ORG_FEATURES
  "POST /v1/cloud/instance/retry", // lib/den.ts:3325, falls back to GET /v1/cloud/instance (unserved)
  "POST /v1/diagnostics/desktop-startup", // lib/den.ts:3063, unobserved: returns the status only
  "GET /v1/inference-providers/inventory/events", // opencode-plugin inventory-events.ts:225-226: a 404 not "organization_not_found" ends the stream; plugin.ts:491 still polls
  "GET /v1/me/activation", // lib/den.ts:3146 -> null
  "POST /v1/me/activation/events", // lib/den.ts:3155 -> null
  "GET /v1/org/auto-router/connect", // cloud-provider-sync.ts:568,470 allowUnavailableResource
  "GET /v1/org/inventory-revision", // lib/den.ts:4291 -> null, never skips a refresh; D35: a revision of skills alone would hide model changes for 15 minutes
  "GET /v1/personal-agents/:p/standing-chat/files/:p/preview", // lib/den.ts:3839 -> null
  "GET /v1/resources", // desktop-cloud-sync.ts:108 throws; extensions-store.ts:382-385 catches it, uses the last sync
  "POST /v1/session-runners/token", // automation-runner-bridge.tsx:102-105: a 404 disconnects the runner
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
  "GET /v1/cloud-coding/gateway/release",
  "POST /v1/cloud-coding/github/link/start",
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
  "GET /v1/direct-downloads/google-workspace/drive-files/:p",
  "GET /v1/direct-downloads/google-workspace/drive-files/:p/content",
  "GET /v1/direct-downloads/microsoft-365/drive-files",
  "GET /v1/direct-downloads/microsoft-365/drive-files/content",
  "POST /v1/direct-uploads/google-workspace/drive-files",
  "POST /v1/direct-uploads/google-workspace/drive-upload-sessions",
  "POST /v1/direct-uploads/google-workspace/gmail-drafts",
  "POST /v1/direct-uploads/microsoft-365/drive-upload-sessions",
  "PUT /v1/direct-uploads/microsoft-365/drive-upload-sessions/content",
  "POST /v1/direct-uploads/microsoft-365/mail-drafts",
  "POST /v1/direct-uploads/slack/files",
  "POST /v1/gateway/usage-limit-reset-requests",
  "POST /v1/inference-providers",
  "GET /v1/inference-providers/:p/connect",
  "GET /v1/inference-providers/:p/credential-sets",
  "PATCH /v1/inference-providers/:p/credential-sets/:p",
  "GET /v1/inference-providers/:p/oauth/start",
  "GET /v1/inference/analytics/:p",
  "GET /v1/inference/free/credential",
  "GET /v1/install-config",
  "POST /v1/install-connect/:p",
  "GET /v1/managed-deployments/:p/runs/:p/approval-check",
  "GET /v1/marketplaces/:p/resolved",
  "GET /v1/mcp-apps",
  "GET /v1/mcp-apps/:p/public-sharing",
  "PUT /v1/mcp-apps/:p/public-sharing",
  "GET /v1/mcp-apps/:p/share-link",
  "POST /v1/mcp-connections/:p/check",
  "PUT /v1/mcp-connections/:p/my-credential",
  "PUT /v1/mcp-connections/:p/shared-credential",
  "GET /v1/me/private-value-events",
  "GET /v1/me/private-value-fills",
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
  "POST /v1/remote-sessions/:p",
  "GET /v1/remote-sessions/bound",
  "POST /v1/remote-sessions/status",
  "GET /v1/remote-sessions/stream",
  "GET /v1/remote-sessions/tail/:p",
  "PUT /v1/session-runners/sessions",
  "GET /v1/sessions",
  "GET /v1/tool-approvals",
  "POST /v1/tool-approvals/:p/decision",
  "POST /v1/telemetry/ingest",
  "GET /v1/workflows/:p",
]);

forEachServerEngine("client paths", (ctx) => {
  test("every path the desktop calls is served, tolerated or a known gap", async () => {
    const app = createApp(ctx.deps);
    // Only an unrouted request reaches this handler; a route's own 404 does not.
    app.notFound((c) =>
      c.json({ error: "not_found" }, 404, { "x-unrouted": "1" }),
    );
    const served = new Set<string>();
    for (const call of clientCalls) {
      const [method = "", path = ""] = call.split(" ");
      const r = await request(app, method, path.replaceAll(":p", "x"));
      // Better Auth answers every /api/auth/* path, with a 404 for one it lacks.
      const unrouted =
        r.headers.get("x-unrouted") === "1" ||
        (path.startsWith("/api/auth/") && r.status === 404);
      if (!unrouted) served.add(call);
    }
    const listed = [...TOLERATED, ...UNSERVED];
    expect({
      unanswered: [...clientCalls].filter(
        (c) => !served.has(c) && !TOLERATED.has(c) && !UNSERVED.has(c),
      ),
      nowServed: listed.filter((c) => served.has(c)),
      noLongerCalled: listed.filter((c) => !clientCalls.has(c)),
    }).toEqual({ unanswered: [], nowServed: [], noLongerCalled: [] });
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
});
