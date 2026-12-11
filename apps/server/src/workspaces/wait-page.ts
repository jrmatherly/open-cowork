import { html } from "hono/html";
import { layout } from "../http/pages.js";

/** No inline script or style: the app-wide CSP forbids both, and wait.js does the work. */
export const waitPage = (state: "starting" | "full", maxRunning: number) =>
  layout(
    "Starting your workspace",
    html`<h1>Starting your workspace</h1>
<p id="wait" data-state="${state}">${
      state === "full"
        ? `All ${maxRunning} workspace slots are in use. This page tries again in a minute.`
        : "This takes up to a minute. The page opens your workspace when it is ready."
    }</p>
<p><a href="/_cowork/logout">Sign out</a></p>
<script src="/_cowork/wait.js"></script>`,
  );

const notSetUp = {
  title: "Workspaces are not set up yet",
  text: "An administrator needs to finish setting up workspaces.",
};

/** The page for each refusal code, by the code `HttpError` carries. */
export const REFUSALS: Record<string, { title: string; text: string }> = {
  seat_limit_pending_d7: {
    title: "Model access is not available for your account yet",
    text: "Ask an administrator when model access opens for your account.",
  },
  budget_not_configured: notSetUp,
  models_not_configured: notSetUp,
  workspaces_not_configured: notSetUp,
  upstream_unavailable: {
    title: "Models are unavailable right now",
    text: "Try again in a minute.",
  },
  workspace_quota_exceeded: {
    title: "No room for a new workspace",
    text: "No room for a new workspace right now. An admin needs to purge a departed member's workspace.",
  },
};

export const refusalPage = (r: { title: string; text: string }) =>
  layout(
    r.title,
    html`<h1>${r.title}</h1>
<p>${r.text}</p>`,
  );

// Served from /_cowork/wait.js. `/_cowork/status` never answers full (it is not stored), so the page carries it.
export const SLOW =
  "Your workspace is taking longer than expected. Reload to try again, or contact an administrator.";

export const WAIT_JS = `"use strict";
(() => {
  const note = document.getElementById("wait");
  const SLOW = ${JSON.stringify(SLOW)};
  let startingSince = null;
  async function poll() {
    let res;
    try {
      res = await fetch("/_cowork/status", { cache: "no-store" });
    } catch {
      // Envoy answered with a redirect to sign-in, which connect-src blocks: a top-level load signs in again.
      location.reload();
      return;
    }
    // Not ours: the route has moved to the workspace.
    if (!(res.headers.get("content-type") ?? "").startsWith("application/json")) {
      location.reload();
      return;
    }
    const { state } = await res.json().catch(() => ({}));
    if (state === "ready") {
      location.reload();
      return;
    }
    // Suspended (the start timed out), absent, or an error body: polling will not change it.
    if (state !== "starting") {
      note.textContent = SLOW;
      return;
    }
    startingSince ??= Date.now();
    if (Date.now() - startingSince >= 180_000) note.textContent = SLOW;
    setTimeout(poll, 2_000);
  }
  if (note?.dataset.state === "full") setTimeout(() => location.reload(), 60_000);
  else setTimeout(poll, 2_000);
})();
`;
