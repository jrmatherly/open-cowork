export const PAGES_CSS_PATH = "/_cowork/pages.css";

export const PAGES_CSS = `/* The server's own pages: sign-in, device codes, connected accounts, the CLI and the workspace wait page.
   Colours match the admin portal (apps/web/src/styles.css). */
:root {
  color-scheme: light dark;
  --bg: light-dark(#f5f6f8, #0e1014);
  --surface: light-dark(#ffffff, #161920);
  --subtle: light-dark(#f0f2f5, #1c2029);
  --fg: light-dark(#14171c, #e7e9ed);
  --muted: light-dark(#5a6270, #9ba3b0);
  --border: light-dark(#dcdfe5, #2a2f3a);
  --control-border: light-dark(#868d9a, #646c7a);
  --accent: light-dark(#2b59c3, #86a8ff);
  --on-accent: light-dark(#ffffff, #0b1530);
  font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
}
* { box-sizing: border-box; }
body {
  display: grid;
  min-height: 100vh;
  margin: 0;
  padding: 1rem;
  place-items: center;
  background: var(--bg);
  color: var(--fg);
}
main {
  width: 100%;
  max-width: 30rem;
  padding: 2rem;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--surface);
  overflow-wrap: anywhere;
}
main:has(pre) { max-width: 46rem; }
main > :first-child { margin-top: 0; }
main > :last-child { margin-bottom: 0; }
h1 { margin: 0 0 0.75rem; font-size: 1.5rem; line-height: 1.25; }
h2 { margin: 0; font-size: 1.05rem; }
p { margin: 0.75rem 0; }
a { color: var(--accent); }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
form { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; margin: 1rem 0 0; }
form > :is(label, input, p) { flex: 1 1 100%; margin: 0; }
label { font-weight: 600; }
input, button {
  min-height: 2.75rem;
  padding: 0.4rem 1rem;
  border: 1px solid var(--control-border);
  border-radius: 8px;
  background: var(--surface);
  color: var(--fg);
  font: inherit;
}
button { cursor: pointer; font-weight: 500; }
button:hover { border-color: var(--accent); }
button:is([value="approve"], #reveal), input + button {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--on-accent);
}
code, pre { font: 0.875rem/1.5 ui-monospace, "SF Mono", Menlo, Consolas, monospace; }
pre {
  padding: 0.75rem 1rem;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--subtle);
  white-space: pre-wrap;
}
ul { margin: 1rem 0 0; padding: 0; list-style: none; }
li { padding: 0.6rem 0; border-top: 1px solid var(--border); }
li:has(h2) { padding: 1.25rem 0; }
li:last-child { padding-bottom: 0; }
li p { margin: 0.25rem 0; color: var(--muted); }
li form { margin-top: 0.75rem; }
li form + p { margin-top: 0.5rem; }
`;
