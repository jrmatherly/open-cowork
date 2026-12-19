const SHIM = `<script>(()=>{const P=window.parent,send=m=>P.postMessage({jsonrpc:"2.0",...m},"*");
window.openworkData=JSON.parse(__DATA__);
const size=()=>send({method:"ui/notifications/size-changed",params:{width:document.documentElement.scrollWidth,height:document.documentElement.scrollHeight}});
addEventListener("message",e=>{const m=e.data;if(e.source!==P||!m||m.jsonrpc!=="2.0")return;
if(m.id===1&&"result"in m){send({method:"ui/notifications/initialized"});size();new ResizeObserver(size).observe(document.documentElement)}
else if(m.id!==undefined&&m.method)send({id:m.id,result:{}})});
send({id:1,method:"ui/initialize",params:{protocolVersion:"2026-01-26",appInfo:{name:"open-cowork-artifact",version:"1"},appCapabilities:{}}})})()</script>`;

/**
 * The stored page inside a fixed html and head that carry the MCP Apps handshake
 * shim and its data. The desktop's patterns always find this head first, so its
 * CSP meta opens head whatever the page's own tags hold; the parser merges or
 * drops the page's html, head and body tags inside our body.
 */
export function servedHtml(html: string, dataJson: string | null): string {
  // A string for JSON.parse: an object literal would treat a "__proto__" key as the prototype.
  const literal = JSON.stringify(dataJson ?? "null")
    .replaceAll("<", "\\u003c")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
  // A function replacer: a replacement string would expand `$&` and its kin.
  const shim = SHIM.replace("__DATA__", () => literal);
  return `<!doctype html><html><head>${shim}</head><body>${html}</body></html>`;
}
