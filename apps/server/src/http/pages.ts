import { html } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";

type Page = HtmlEscapedString | Promise<HtmlEscapedString>;

// No inline <style> or <script>: the CSP forbids both.
const layout = (
  title: string,
  body: Page,
  head: Page = html``,
) => html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
${head}
</head>
<body>
${body}
</body>
</html>`;

export const signInFailedPage = () =>
  layout(
    "Sign-in failed",
    html`<h1>Sign-in failed</h1>
<p>Sign-in failed. Ask an administrator to add you to cowork-users.</p>`,
  );

export const badSchemePage = () =>
  layout(
    "Unsupported app",
    html`<h1>Unsupported app</h1>
<p>This sign-in link names an app this server does not support.</p>`,
  );

export const notMemberPage = () =>
  layout(
    "No access",
    html`<h1>No access</h1>
<p>Your account does not have access. Ask an administrator to add you to cowork-users.</p>`,
  );

export const handoffPage = (deepLink: string) =>
  layout(
    "Opening OpenWork",
    html`<h1>Opening OpenWork</h1>
<p>If OpenWork does not open, <a href="${deepLink}">Open OpenWork</a>.</p>`,
    html`<meta http-equiv="refresh" content="0;url=${deepLink}">`,
  );
