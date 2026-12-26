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
  const RELOADED = "cowork-wait-reload";
  let startingSince = null;
  let errors = 0;
  function stop() {
    note.textContent = SLOW;
  }
  async function poll() {
    let res;
    try {
      res = await fetch("/_cowork/status", { cache: "no-store" });
    } catch {
      // The fetch itself failed (network, or a redirect connect-src blocks): a top-level load recovers.
      // A second failure soon after means something else blocks the fetch, so do not loop.
      const last = Number(sessionStorage.getItem(RELOADED) ?? 0);
      if (Date.now() - last < 10_000) return stop();
      sessionStorage.setItem(RELOADED, String(Date.now()));
      location.reload();
      return;
    }
    // Not ours: the route has moved to the workspace, or the gateway's sign-in expired (its 401 is not
    // JSON). A top-level load handles both.
    if (!(res.headers.get("content-type") ?? "").startsWith("application/json")) {
      location.reload();
      return;
    }
    const { state } = await res.json().catch(() => ({}));
    // Ready: the root signs in through the enter page; any other path (a deep link, a /den-auth link
    // caught while the gateway catches up) loads again as it was.
    if (state === "ready") {
      if (location.pathname === "/" || location.pathname === "/_cowork/enter") {
        location.replace("/_cowork/enter");
      } else {
        location.reload();
      }
      return;
    }
    // An error body (a cluster read failed) may pass; three in a row will not.
    if (state === undefined && ++errors < 3) {
      setTimeout(poll, 2_000);
      return;
    }
    // Suspended (the start timed out) or absent: polling will not change it.
    if (state !== "starting") return stop();
    errors = 0;
    startingSince ??= Date.now();
    if (Date.now() - startingSince >= 180_000) stop();
    setTimeout(poll, 2_000);
  }
  if (note?.dataset.state === "full") setTimeout(() => location.reload(), 60_000);
  else setTimeout(poll, 2_000);
})();
`;

/** Shown on a ready workspace's `/` and `/_cowork/enter`; enter.js signs the web UI in. */
export const enterPage = () =>
  layout(
    "Opening your workspace",
    html`<h1>Opening your workspace</h1>
<p id="enter">Signing you in…</p>
<p><a href="/_cowork/logout">Sign out</a></p>
<script src="/_cowork/enter.js"></script>`,
  );

export const ENTER_FAILED = "Couldn't sign you in. Reload to try again.";

// The page's boot script seeds the shell's own preferences (`shell-config.tsx`, `openwork-models-promo.ts`
// at v0.18.82) instead of editing the chunk. cloudSignin is left alone: false hides the page's Sign in button.
export const SHELL_SEED_JS = `try{const k="openwork.shell-config";let c={};try{c=JSON.parse(localStorage.getItem(k))||{}}catch{}
localStorage.setItem(k,JSON.stringify({...c,docsButton:false,feedbackButton:false}));
localStorage.setItem("openwork.openworkModelsPromo.hidden","1")}catch{}`;

// Served from /_cowork/enter.js. Mints a web grant and hands it to the web UI's own /den-auth link.
export const ENTER_JS = `"use strict";
(async () => {
  const note = document.getElementById("enter");
  const RELOADED = "cowork-enter-reload";
  const reloadedBefore = sessionStorage.getItem(RELOADED) !== null;
  sessionStorage.removeItem(RELOADED);
  let res;
  try {
    res = await fetch("/_cowork/grant", { method: "POST", credentials: "same-origin" });
  } catch {
    note.textContent = ${JSON.stringify(ENTER_FAILED)};
    return;
  }
  if (res.ok) {
    const { url } = await res.json().catch(() => ({}));
    if (typeof url === "string" && url.startsWith("/den-auth?")) {
      location.replace(url);
      return;
    }
  } else if (
    res.status === 401 &&
    !(res.headers.get("content-type") ?? "").startsWith("application/json") &&
    !reloadedBefore
  ) {
    // The gateway's sign-in expired (its 401 is plain text): a top-level load signs in again. Twice in a row is something else.
    sessionStorage.setItem(RELOADED, "1");
    location.reload();
    return;
  }
  note.textContent = ${JSON.stringify(ENTER_FAILED)};
})();
`;

export const ENDED =
  "Your sign-in has ended. Copy any message that wasn't sent, then reload to sign in again. ";

// Follows the seed in /_cowork/analytics.js, which the web UI's page loads first. Without it the page looks
// normal once the gateway's sign-in has ended, and a message sent then is lost on the reload.
export const ENDED_JS = `(() => {
  const real = window.fetch;
  let bar;
  window.fetch = async (...args) => {
    const res = await real(...args);
    if (!res.url.startsWith(location.origin + "/")) return res;
    // The gateway's 401 is plain text; the workspace's and ours are JSON.
    const ended =
      res.status === 401 &&
      !(res.headers.get("content-type") ?? "").startsWith("application/json");
    if (ended && !bar) {
      bar = document.createElement("div");
      bar.setAttribute("role", "alert");
      bar.style.cssText = "position:fixed;inset:0 0 auto;z-index:2147483647;padding:10px;text-align:center;background:#7a2e0e;color:#fff;font:14px system-ui";
      bar.textContent = ${JSON.stringify(ENDED)};
      const reload = document.createElement("button");
      reload.textContent = "Reload";
      reload.style.cssText = "color:inherit;text-decoration:underline";
      reload.onclick = () => location.reload();
      bar.append(reload);
      document.body.append(bar);
    } else if (res.ok && bar) {
      // Signed in again in another tab, or the gateway's refresh had only failed once.
      bar.remove();
      bar = undefined;
    }
    return res;
  };
})();`;
