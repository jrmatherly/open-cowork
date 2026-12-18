const SHIM = `<script>(()=>{const P=window.parent,send=m=>P.postMessage({jsonrpc:"2.0",...m},"*");
window.openworkData=__DATA__;
const size=()=>send({method:"ui/notifications/size-changed",params:{width:document.documentElement.scrollWidth,height:document.documentElement.scrollHeight}});
addEventListener("message",e=>{const m=e.data;if(e.source!==P||!m||m.jsonrpc!=="2.0")return;
if(m.id===1&&"result"in m){send({method:"ui/notifications/initialized"});size();new ResizeObserver(size).observe(document.documentElement)}
else if(m.id!==undefined&&m.method)send({id:m.id,result:{}})});
send({id:1,method:"ui/initialize",params:{protocolVersion:"2026-01-26",appInfo:{name:"open-cowork-artifact",version:"1"},appCapabilities:{}}})})()</script>`;

// The desktop's own root and head patterns (c: mcp-app-frame.tsx:249,256), so the shim lands where its CSP meta goes.
export const ROOT = /<html(?:\s[^>]*)?>/i;
export const HEAD = /<head(?:\s[^>]*)?>/i;

const after = (html: string, m: RegExpExecArray, insert: string) => {
  const at = m.index + m[0].length;
  return html.slice(0, at) + insert + html.slice(at);
};

/**
 * The stored page with the MCP Apps handshake shim and its data inline. Only
 * `slice` and function replacers: a replacement string would expand `$&` and its kin.
 */
export function servedHtml(html: string, dataJson: string | null): string {
  const literal = (dataJson ?? "null")
    .replaceAll("<", "\\u003c")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
  const shim = SHIM.replace("__DATA__", () => literal);
  const root = ROOT.exec(html);
  if (root === null)
    return `<!doctype html><html><head>${shim}</head><body>${html}</body></html>`;
  const head = HEAD.exec(html);
  return head === null
    ? after(html, root, `<head>${shim}</head>`)
    : after(html, head, shim);
}
