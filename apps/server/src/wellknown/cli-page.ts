import { html } from "hono/html";
import { layout } from "../http/pages.js";

/** Where the CLI keeps the model key, in shell syntax; the well-known `auth.command` reads it. */
// biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax, not a template.
export const KEY_FILE = "${XDG_CONFIG_HOME:-$HOME/.config}/open-cowork/key";
const KEY_DIR = KEY_FILE.slice(0, KEY_FILE.lastIndexOf("/"));

/** `/cli`: the caller's model key on request, and the OpenCode CLI setup. */
export const cliPage = (origin: string) =>
  layout(
    "Use the OpenCode CLI",
    html`<h1>Use the OpenCode CLI</h1>
<p>Reveal your model key, copy it, then run these lines in a terminal.</p>
<p>This server is tested with OpenCode 1.19.6 and 2.5.1. If OpenWork runs on the same Mac, first set <code>OPENCODE_DB</code> to a file of its own, for example <code>export OPENCODE_DB="$HOME/.local/share/opencode/cli.db"</code>, in your shell profile, then open a new terminal window. Set it before you sign in: OpenCode 2.x keeps its sign-in in that database, and without it either version creates the database OpenWork reads.</p>
<p><button type="button" id="reveal">Reveal</button></p>
<p><code id="key"></code></p>
<pre><code>(umask 077 &amp;&amp; mkdir -p "${KEY_DIR}" &amp;&amp; pbpaste &gt; "${KEY_FILE}" &amp;&amp; chmod 600 "${KEY_FILE}")
opencode auth login ${origin}
opencode models</code></pre>
<p>On Linux, use <code>wl-paste</code> or <code>xclip -o</code> in place of <code>pbpaste</code>.</p>
<p>After a key rotation, run <code>opencode auth login ${origin}</code> again; until then OpenCode reports <code>failed to fetch remote config</code>. OpenCode 1.x loads this config once per session: restart it after 72 hours to renew its MCP access. With OpenCode 2.x, run <code>opencode service restart</code> after 72 hours.</p>`,
    html`<script src="/cli/reveal.js" defer></script>`,
  );
