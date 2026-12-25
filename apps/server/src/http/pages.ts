import { html } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import { PAGES_CSS_PATH } from "./pages-css.js";

type Page = HtmlEscapedString | Promise<HtmlEscapedString>;

// No inline <style> or <script>: the CSP forbids both.
export const layout = (
  title: string,
  body: Page,
  head: Page = html``,
) => html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<link rel="stylesheet" href="${PAGES_CSS_PATH}">
${head}
</head>
<body>
<main>
${body}
</main>
</body>
</html>`;

export const signInFailedPage = (usersGroup?: string) =>
  layout(
    "Sign-in failed",
    html`<h1>Sign-in failed</h1>
<p>${
      usersGroup === undefined
        ? "Sign-in did not finish. Try again; if it keeps failing, tell an administrator."
        : html`Sign-in failed. Ask an administrator to add you to ${usersGroup}.`
    }</p>`,
  );

export const badSchemePage = () =>
  layout(
    "Unsupported app",
    html`<h1>Unsupported app</h1>
<p>This sign-in link names an app this server does not support.</p>`,
  );

export const notMemberPage = (usersGroup: string) =>
  layout(
    "No access",
    html`<h1>No access</h1>
<p>Your account does not have access. Ask an administrator to add you to ${usersGroup}.</p>`,
  );

export const handoffPage = (deepLink: string) =>
  layout(
    "Opening OpenWork",
    html`<h1>Opening OpenWork</h1>
<p>If OpenWork does not open, <a href="${deepLink}">Open OpenWork</a>.</p>`,
    html`<meta http-equiv="refresh" content="0;url=${deepLink}">`,
  );

const codeForm = (notice: string | null) => html`<h1>Connect a device</h1>
${notice === null ? "" : html`<p>${notice}</p>`}
<form method="get" action="/device">
<label for="user_code">Enter the code shown on your device</label>
<input id="user_code" name="user_code" autocomplete="off" autocapitalize="characters" required>
<button type="submit">Continue</button>
</form>`;

export const deviceEntryPage = (notice: string | null = null) =>
  layout("Connect a device", codeForm(notice));

export const deviceApprovePage = (opts: {
  userCode: string;
  shownCode: string;
  age: string;
  orgName: string;
  email: string;
}) =>
  layout(
    "Approve sign-in",
    html`<h1>Approve sign-in to ${opts.orgName}</h1>
<p>Code: <strong>${opts.shownCode}</strong> (started ${opts.age})</p>
<p>Signed in as ${opts.email}.</p>
<p>Approve only if you just started sign-in on your own device.</p>
<form method="post" action="/device">
<input type="hidden" name="user_code" value="${opts.userCode}">
<button type="submit" name="decision" value="approve">Approve</button>
<button type="submit" name="decision" value="deny">Deny</button>
</form>`,
  );

export const deviceDonePage = () =>
  layout(
    "Done",
    html`<h1>Done</h1>
<p>You can return to OpenWork.</p>`,
  );

// A link, not a redirect: CSP `form-action 'self'` blocks a form POST's
// redirect chain once it leaves for the identity provider.
export const signInAgainPage = (next: string) =>
  layout(
    "Sign in again",
    html`<h1>Your sign-in has ended</h1>
<p>Sign in again to continue.</p>
<p><a href="/auth/sign-in?next=${encodeURIComponent(next)}">Sign in again</a></p>`,
  );

export const tooManyAttemptsPage = () =>
  layout(
    "Too many attempts",
    html`<h1>Too many attempts</h1>
<p>Too many codes were not found. Wait a few minutes, then try again.</p>`,
  );

// new code: P4's upstream connect pages.
export type ConnectionRow = {
  id: string;
  name: string;
  status:
    | "connected"
    | "new_permissions"
    | "reconnect_required"
    | "not_connected";
  label: string | null;
  connectUrl: string | null;
  allowAutomations: boolean;
  /** The vendor has no revoke endpoint, so disconnecting only deletes our copy. */
  keepsGrant: boolean;
};

const statusText: Record<ConnectionRow["status"], string> = {
  connected: "Connected",
  new_permissions: "Connected; reconnect for new permissions",
  reconnect_required: "Needs reconnecting",
  not_connected: "Not connected",
};

const connectionItem = (r: ConnectionRow) => html`<li>
<h2>${r.name}</h2>
<p>${statusText[r.status]}${r.label === null ? "" : html` as ${r.label}`}</p>
${r.connectUrl === null ? "" : html`<p><a href="${r.connectUrl}">${r.status === "not_connected" ? "Connect" : "Reconnect"}</a></p>`}
${
  r.status === "not_connected"
    ? ""
    : html`<form method="post" action="/connections/${r.id}/disconnect">
<button type="submit">Disconnect</button>
</form>
${r.keepsGrant ? html`<p>Disconnecting removes our copy. ${r.name} keeps the access you granted until you remove it in your account there.</p>` : ""}
<form method="post" action="/connections/${r.id}/automations">
<input type="hidden" name="allow" value="${r.allowAutomations ? "off" : "on"}">
<p>Automations ${r.allowAutomations ? "may" : "may not"} use this account.</p>
<button type="submit">${r.allowAutomations ? "Stop automations using it" : "Allow automations"}</button>
</form>`
}
</li>`;

export const homePage = (opts: {
  email: string;
  workspaces: boolean;
  cloudChats: boolean;
  skills: boolean;
  liveArtifacts: boolean;
}) =>
  layout(
    "Open CoWork",
    html`<h1>Open CoWork</h1>
<p>Signed in as ${opts.email}.</p>
<ul>
<li><a href="/connections">Connected accounts</a></li>
<li><a href="/cli">Use the OpenCode CLI</a></li>
${opts.skills ? html`<li><a href="/skills">Your skills</a></li>` : ""}
${opts.liveArtifacts ? html`<li><a href="/artifacts">Live artifacts</a></li>` : ""}
${opts.workspaces ? html`<li><a href="/workspace">Open your browser workspace</a>${opts.cloudChats ? ". Your cloud chats are there too." : ""}</li>` : ""}
</ul>`,
  );

export const connectionsPage = (rows: ConnectionRow[]) =>
  layout(
    "Connected accounts",
    html`<h1>Connected accounts</h1>
${
  rows.length === 0
    ? html`<p>Your organization has not granted you any service to connect. <a href="/home">Back to your home page</a>.</p>`
    : html`<ul>
${rows.map(connectionItem)}
</ul>`
}`,
  );

export const connectedPage = (name: string) =>
  layout(
    "Connected",
    html`<h1>Connected</h1>
<p>${name} is connected. Return to OpenWork.</p>
<p><a href="/connections">Connected accounts</a></p>`,
  );

export const connectCancelledPage = () =>
  layout(
    "Connection cancelled",
    html`<h1>Connection cancelled</h1>
<p>Nothing was connected. Return to OpenWork to try again.</p>`,
  );

export const connectFailedPage = () =>
  layout(
    "Connection failed",
    html`<h1>Connection failed</h1>
<p>The service did not complete the connection. Return to OpenWork to try again.</p>`,
  );

// new code: Wave 3's member skills.
export type SkillRow = {
  id: string;
  name: string;
  title: string;
  /** Of the newest text. */
  state:
    | "private"
    | "pending"
    | "denied"
    | "approved"
    /** Approved, and the organization has other text under this name. */
    | "differs"
    | "published";
  /** The waiting request; `earlier` when it names an older text than the newest. */
  asked: { reason: string | null; earlier: boolean } | null;
  earlierApproved: boolean;
};

const skillState: Record<SkillRow["state"], string> = {
  private: "Private. Only you can use it.",
  pending: "Waiting for an administrator",
  denied: "Declined. Only you can use it.",
  approved: "Approved, waiting to be published",
  differs:
    "Approved. The organization's skill with this name has different text.",
  published: "Published to everyone",
};

/** While the skills repository is not loaded: nothing about what is published. */
const loadingState: typeof skillState = {
  ...skillState,
  private: "Your own skill",
  denied: "Declined by an administrator",
  approved: "Approved by an administrator",
};

/** This text needs no further decision. */
const decided = (r: SkillRow) =>
  r.state === "approved" || r.state === "differs" || r.state === "published";

const skillItem = (r: SkillRow, sharing: keyof typeof sharingText) => html`<li>
<h2 id="title-${r.id}">${r.title}</h2>
<p><code>${r.name}</code></p>
<p>${(sharing === "loading" ? loadingState : skillState)[r.state]}</p>
${r.earlierApproved && !decided(r) ? html`<p>An administrator approved an earlier version of this skill. That approval does not cover the current text.</p>` : ""}
${r.asked?.earlier ? html`<p>You asked to share an earlier version of this skill. ${sharing === "open" && !decided(r) ? "To share the current text, withdraw that request and ask again." : "That request is still waiting."}</p>` : ""}
${r.asked?.reason ? html`<p>Your reason: ${r.asked.reason}</p>` : ""}
${
  r.asked !== null
    ? html`<form method="post" action="/skills/${r.id}/withdraw">
<button type="submit" aria-describedby="title-${r.id}">Withdraw request</button>
</form>`
    : sharing === "open" && !decided(r)
      ? html`<form method="post" action="/skills/${r.id}/ask">
<label for="reason-${r.id}">Reason (optional)</label>
<input id="reason-${r.id}" name="reason" maxlength="2000" autocomplete="off" aria-describedby="title-${r.id}">
<button type="submit" aria-describedby="title-${r.id}">Ask to share with everyone</button>
</form>`
      : ""
}
</li>`;

const sharingText = {
  open: "Ask to share a skill with everyone in your organization. An administrator reads its current text and decides.",
  loading:
    "The organization's skills are still loading, so what is published is not known yet. Reload this page in a few minutes to ask. If this lasts, tell your administrator.",
  none: "Sharing is not available: your organization has no skills repository.",
};

export const skillsPage = (
  rows: SkillRow[],
  sharing: keyof typeof sharingText,
) =>
  layout(
    "Your skills",
    html`<h1>Your skills</h1>
<p>${sharingText[sharing]}</p>
${
  rows.length === 0
    ? html`<p>You have no skills yet. Create one in the OpenWork desktop app, in the Library.</p>`
    : html`<ul>
${rows.map((r) => skillItem(r, sharing))}
</ul>`
}
<p><a href="/home">Back to your home page</a></p>`,
  );

// new code: Wave 3's live artifacts (D106).
export type LiveArtifactRow = {
  id: string;
  title: string;
  /** The one shown here, which Allow sends back. */
  revisionId: string;
  /** Their email. */
  author: string;
  calls: { tool: string; arguments: Record<string, unknown> }[];
  allowed: boolean;
};

// Control, format, private-use and unassigned characters, and those a browser draws as nothing (as the admin's skill review).
const HIDDEN = /(?!\n)[\p{C}\p{Default_Ignorable_Code_Point}]/gu;
/** An author's text, with what could hide or reorder it named: the reader decides by what they see. */
const visible = (text: string) =>
  text.replace(
    HIDDEN,
    (c) =>
      `[U+${(c.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, "0")}]`,
  );

const liveArtifactItem = (r: LiveArtifactRow) => html`<li>
<h2 id="title-${r.id}">${visible(r.title)}</h2>
<p>By ${r.author}</p>
<p>${r.allowed ? "Allowed. If the artifact changes, you are asked again." : "Not allowed. It cannot read your data."}</p>
<p>It calls these tools with your connections: ${[...new Set(r.calls.map((c) => c.tool))].map((t, i) => html`${i === 0 ? "" : ", "}<code>${t}</code>`)}</p>
<p>With these arguments:</p>
${r.calls.map(
  (call) => html`<p><code>${call.tool}</code></p>
<pre>${visible(JSON.stringify(call.arguments))}</pre>
`,
)}
<form method="post" action="/artifacts/${r.id}/${r.allowed ? "stop" : "allow"}">
<button type="submit" aria-describedby="title-${r.id}">${r.allowed ? "Stop" : "Allow"}</button>
${r.allowed ? "" : html`<input type="hidden" name="revision" value="${r.revisionId}">`}
</form>
</li>`;

/** `changed`: the last Allow named a version that is no longer the pinned one. */
export const liveArtifactsPage = (rows: LiveArtifactRow[], changed = false) =>
  layout(
    "Live artifacts",
    html`<h1>Live artifacts</h1>
${changed ? html`<p role="alert">That artifact changed or is no longer pinned, so nothing was allowed. If it is still listed, read it again before you allow it.</p>` : ""}
<p>A live artifact reads your own data each time you open it in the OpenWork desktop app. These are pinned for everyone in your organization.</p>
<p>Allow an artifact only if you trust its author. It shows your data only to you, but its author could have built it to send that data elsewhere.</p>
${
  rows.length === 0
    ? html`<p>No one else has a pinned live artifact now.</p>`
    : html`<ul>
${rows.map(liveArtifactItem)}
</ul>`
}
<p><a href="/home">Back to your home page</a></p>`,
  );
