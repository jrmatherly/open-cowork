import { createHmac, randomBytes } from "node:crypto";

// shortcut: one key per process, so a restart reloads an open page once. Share the key before running a second replica.
const NONCE_KEY = randomBytes(32);

const SHIM = `<script>(()=>{const P=window.parent,send=m=>P.postMessage({jsonrpc:"2.0",...m},"*");
__DATA__
const size=()=>send({method:"ui/notifications/size-changed",params:{width:document.documentElement.scrollWidth,height:document.documentElement.scrollHeight}});
addEventListener("message",e=>{const m=e.data;if(e.source!==P||!m||m.jsonrpc!=="2.0")return;
if(m.id===1&&"result"in m){send({method:"ui/notifications/initialized"});size();new ResizeObserver(size).observe(document.documentElement)}
else if(m.id!==undefined&&m.method)send({id:m.id,result:{}})});
send({id:1,method:"ui/initialize",params:{protocolVersion:"2026-01-26",appInfo:{name:"open-cowork-artifact",version:"1"},appCapabilities:{}}})})()</script>`;

/**
 * The stored page inside a fixed html and head that carry the MCP Apps handshake
 * shim, its data and a live artifact's results. The desktop's patterns always find this head first, so its
 * CSP meta opens head whatever the page's own tags hold; the parser merges or
 * drops the page's html, head and body tags inside our body.
 *
 * Only the shim and the page's own script tags run, by a nonce: text in the data
 * that the page shows as HTML must not. The nonce covers everything in the page,
 * so no text in it can hold its own nonce, and the same page is the same string:
 * the desktop reloads the frame when the string changes.
 */
export function servedHtml(
  html: string,
  dataJson: string | null,
  liveJson?: string,
): string {
  // A string for JSON.parse: an object literal would treat a "__proto__" key as the prototype.
  const set = (name: string, json: string) =>
    `window.${name}=JSON.parse(${JSON.stringify(json)
      .replaceAll("<", "\\u003c")
      .replaceAll("\u2028", "\\u2028")
      .replaceAll("\u2029", "\\u2029")});`;
  const values =
    set("openworkData", dataJson ?? "null") +
    (liveJson === undefined ? "" : set("openworkLive", liveJson));
  // A function replacer: a replacement string would expand `$&` and its kin.
  const shim = SHIM.replace("__DATA__", () => values);
  const nonce = createHmac("sha256", NONCE_KEY)
    .update(JSON.stringify([html, dataJson, liveJson]))
    .digest("hex");
  // No quotes: they would end a string in the page's script that holds a script tag.
  const allowed = (s: string) =>
    s.replace(/<script(?=[\t\n\f\r />])/gi, `<script nonce=${nonce} `);
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="script-src 'nonce-${nonce}'">${allowed(shim)}</head><body>${allowed(html)}</body></html>`;
}
