// Patches the web UI built in the Dockerfile's `web` stage, and four server edits (THIRD_PARTY_NOTICES says what changes and why).
// Usage: node patch-web-ui.mjs <openwork-server package dir>. Any miss exits 1 and fails the image build.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join, relative } from "node:path";

const fail = (msg) => {
  console.error(`web-ui patch: ${msg}`);
  process.exit(1);
};
const pkg = process.argv[2];
if (!pkg) fail("usage: node patch-web-ui.mjs <openwork-server package dir>");
for (const dir of ["web", "dist"]) if (!existsSync(join(pkg, dir))) fail(`nothing to scan: ${dir} is missing`);
const web = join(pkg, "web");
const chunks = readdirSync(join(web, "assets")).filter((f) => /^app-.*\.js$/.test(f));
if (chunks.length !== 1) fail(`entry-chunk: expected 1 match in assets, found ${chunks.length}`);
const ENTRY = `assets/${chunks[0]}`;
// The server bundle, relative to web/ like the other files.
const SERVER = "../dist/openwork-server.mjs";

const G = "globalThis.__OCW_ANALYTICS__";
const ON_DESKTOP = "Change this in the OpenWork desktop app.";
// Anchors use string literals and property names, never minified names: those change with every upstream build.
const EDITS = [
  { file: ENTRY, name: "connect-status",
    anchor: /\?\{state:"needs_attention",label:"Needs attention",description:[^}]*\}:/g, to: "?null:" },
  { file: ENTRY, name: "diagnostics-summary",
    anchor: /\{tone:"error",label:"Needs attention",detail:`[^`]*Copy the report and send it to OpenWork support\.`\}/g,
    to: '{tone:"neutral",label:"Not used here",detail:"This workspace does not use OpenWork\'s connected tools. Your organization sets up tools and models another way."}' },
  { file: ENTRY, name: "posthog-key", anchor: /"phc_[A-Za-z0-9]{20,}"/g, to: `(${G}?.key??"")` },
  { file: ENTRY, name: "posthog-host", anchor: /"https:\/\/us\.i\.posthog\.com"/g, to: `(${G}?.host??"")` },
  { file: "index.html", name: "analytics-config-script",
    anchor: /<script type="module" crossorigin src="\/assets\/app-/g,
    to: '<script src="/_cowork/analytics.js"></script>\n    $&' },
  // $identify carries the member's user id. It is sent only when the org server's script sets identify:true.
  { file: ENTRY, name: "identify-gate",
    anchor: /[\w$]+\("\$identify",\{/g, to: `${G}?.identify===!0&&$&` },
  // The default sign-in link opens this host, whose "/" is the org server's enter page, after any page load.
  { file: ENTRY, name: "sign-in-origin",
    anchor: /\([\w$]+\(\)\.baseUrl,"sign-up"\)/g, to: '(location.origin,"sign-up")' },
  // Dead controls (D99): each leaves the workspace's origin, is refused, or says something untrue. A server field that
  // hides one (`canShare`, `role`) makes the page say something false. `sign-in-origin` stays beside `default-base-origin`:
  // a browser that signed out on an older page still stores the vendor's address.
  { file: ENTRY, name: "default-base-origin",
    anchor: /\.trim\(\)\|\|"https:\/\/app\.openworklabs\.com"/g, to: ".trim()||location.origin" },
  { file: ENTRY, name: "hide-environment-tab", anchor: /"shortcuts","environment"\]/g, to: '"shortcuts"]' },
  { file: ENTRY, name: "hide-general-cards",
    anchor: /,\{tab:"environment",icon:[\w$]+,title:"Environment",desc:"[^"]*"\},\{tab:"updates",icon:[\w$]+,title:"Updates",desc:"[^"]*"\}\]/g, to: "]" },
  { file: ENTRY, name: "hide-feedback-card",
    anchor: /[\w$]+\.jsxs\("div",\{className:"space-y-3",children:\[[\w$]+\.jsx\("div",\{className:"[^"]*",children:"Help"\}\)/g, to: "!1&&$&" },
  { file: ENTRY, name: "hide-help-commands",
    anchor: /,\{id:"open-docs",(?:(?!"https:\/\/openwork\.dev\/feedback")[^])*"https:\/\/openwork\.dev\/feedback"\)\}\}\]/g, to: "]" },
  { file: ENTRY, name: "hide-add-workspace",
    anchor: /[\w$]+\(\)\?(?=[\w$]+\.jsx\("button",\{type:"button",className:[\w$]+\("ml-auto",[\w$]+\),onClick:[\w$]+\.onOpenCreateWorkspace,)/g, to: "!1?" },
  { file: ENTRY, name: "hide-new-workspace-command",
    anchor: /[\w$]+\.onCreateWorkspace\?(?=\[\{id:"workspace\.create")/g, to: "!1?" },
  { file: ENTRY, name: "hide-models-tab", anchor: /libraryModels:[\w$]+\?(?=\{providers:)/g, to: "libraryModels:!1?" },
  { file: ENTRY, name: "hide-cloud-computer",
    anchor: /![\w$]+\(\)&&[\w$]+\.openworkServerClient\?(?=[\w$]+\.jsx\([\w$]+,\{client:[\w$]+\.openworkServerClient\}\):null)/g, to: "!1?" },
  { file: ENTRY, name: "hide-new-agent",
    anchor: /[\w$]+\.jsx\("button",\{type:"button","data-agents-new":!0,/g, to: "!1&&$&" },
  { file: ENTRY, name: "hide-agent-menu",
    anchor: /[\w$]+&&[\w$]+\?(?=[\w$]+\([\w$]+,\{onRename:\(\)=>)/g, to: "!1?" },
  { file: ENTRY, name: "hide-agent-share", anchor: /[\w$]+&&[\w$]+\.canShare!==!1&&/g, to: "!1&&" },
  { file: ENTRY, name: "hide-agent-duplicate",
    anchor: /[\w$]+\.jsxs\([\w$]+,\{type:"button",variant:"outline",size:"sm",className:"[^"]*","data-agent-duplicate":!0,/g, to: "!1&&$&" },
  { file: ENTRY, name: "lock-agent-schedule",
    anchor: /(title:[\w$]+\?)void 0(:[\w$]+\("agents\.panel_schedule_readonly"\),size:"sm",checked:[\w$]+,disabled:)/g,
    to: `$1"${ON_DESKTOP}"$2!0||` },
  { file: ENTRY, name: "lock-agent-tools",
    anchor: /([\w$]+\("agents\.permissions_collaborator",\{owner:[\w$]+\([\w$]+\.owner\)\}\):)null/g,
    to: `$1"${ON_DESKTOP}"` },
  { file: ENTRY, name: "lock-agent-budget", anchor: /owner:[\w$]+\.role==="owner"(?=,budget:)/g, to: "owner:!1" },
  // The org server's pod mounts org skills read-only at /.claude/skills, so Remove there would fail with EROFS (a 500).
  { file: SERVER, name: "skill-read-only",
    anchor: /(throw new ApiError\(404, "skill_not_found", `Skill not found: \$\{trimmed\}`\);\n  \}\n)(  const skillDir = dirname)/g,
    to: '$1  if (item.path.startsWith("/.claude/skills/")) {\n    throw new ApiError(403, "skill_read_only", "This skill is provided by your organization, so it can\'t be removed here.");\n  }\n$2' },
  // App pages: the host lists servers from the member's config only. Our tools entry is in the managed one, its key
  // in a file. It is the only server the engine may use, and the host matches names by prefix, so the rest go.
  { file: SERVER, name: "app-host-tools",
    anchor: /(  if \(!serverConfig\.desktopWorkspaceMcpApps\))\n    return items;/g,
    to: `$1 {
    const { readFileSync: read } = process.getBuiltinModule("node:fs");
    const tools = JSON.parse(read("/etc/opencode/opencode.json", "utf8")).mcp?.tools;
    if (!tools) return [];
    const headers = Object.fromEntries(Object.entries(tools.headers ?? {}).map(([k, v]) =>
      [k, v.replace(/\\{file:([^}]+)\\}/g, (_, f) => read(f, "utf8").trim())]));
    return [{ name: "tools", source: "config.global", config: { ...tools, headers } }];
  }` },
  // A page asks for its service's own tool names, and our vMCP lists them prefixed, with a mark that says both. The page's own
  // service comes first: its short name can be another service's full one. All that follows, the call too, uses the full name.
  // A refresh was checked above by the full name of the tool it launched, so it keeps to that.
  { file: SERVER, name: "app-host-names",
    anchor: /    const tool = (tools\.find\(\(candidate\) => candidate\.name === input2\.name\);\n)(?=    if \(!tool\)\n      throw new McpAppHostError\("tool_not_found", "The requested same-server)/g,
    to: `    const markOf = (candidate) => candidate._meta?.["open-cowork/tool"];
    const service = markOf(original)?.backend;
    const tool = (expectedResourceDigest === undefined && service && tools.find((candidate) => markOf(candidate)?.backend === service && markOf(candidate).name === input2.name)) || $1    if (tool)
      input2 = { ...input2, name: tool.name };
` },
  // A page's call never reaches the engine, so the org's ask and deny rules would not apply to it.
  { file: SERVER, name: "app-host-rules",
    anchor: /(throw new McpAppHostError\("tool_not_found", "The requested same-server MCP tool was not found\."\);\n)(    if \(!toolVisibility\(tool, "app"\)\))/g,
    to: `$1    if (input2.serverName === "tools") {
      const org = JSON.parse(process.getBuiltinModule("node:fs").readFileSync("/etc/opencode/opencode.json", "utf8"));
      const name = projectedMcpToolName("tools", tool.name);
      const hit = (p) => openCodeWildcardMatch(name, p.split(":")[0]);
      const all = typeof org.permission === "string" ? { "*": org.permission } : org.permission ?? {};
      const rule = Object.entries(all).filter(([p]) => hit(p)).at(-1)?.[1] ?? "allow";
      const policies = (action) => (org.policies ?? []).filter((p) => p.action === action && hit(p.resource));
      if (rule !== "allow" || policies("tool.use").some((p) => p.effect === "deny") || policies("experimental.tool.auto").at(-1)?.effect === "deny")
        throw new McpAppHostError("tool_denied", "Your organization asks before this tool runs, or doesn't allow it, so a page can't use it. Ask in the chat instead.");
    }
$2` },
];
// Scanned in every .js .mjs .html .css .json .map under web/ and dist/, read as latin1. A missing
// web/ or dist/ is an error, not a clean scan. All three ignore case, as the grep in test.sh does.
const FORBIDDEN = [
  ["posthog-key", /phc_[A-Za-z0-9]{20,}/i],
  ["posthog-host", /posthog\.com/i],
  ["sentry-dsn", /https:\/\/[\w.-]+@[\w.-]+(?::\d+)?\/\d+/i],
];
const SCANNED = new Set([".js", ".mjs", ".html", ".css", ".json", ".map"]);

// latin1 keeps every byte as it is.
const files = new Map([ENTRY, "index.html", SERVER].map((f) => [f, readFileSync(join(web, f), "latin1")]));
for (const { file, name, anchor, to } of EDITS) {
  const found = files.get(file).match(anchor)?.length ?? 0;
  if (found !== 1) fail(`${name}: expected 1 match in ${file}, found ${found}`);
  files.set(file, files.get(file).replace(anchor, to));
}
for (const [file, text] of files) writeFileSync(join(web, file), text, "latin1");

for (const dir of ["web", "dist"]) {
  for (const entry of readdirSync(join(pkg, dir), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !SCANNED.has(extname(entry.name))) continue;
    const path = join(entry.parentPath, entry.name);
    const text = readFileSync(path, "latin1");
    for (const [name, re] of FORBIDDEN) {
      if (re.test(text)) fail(`upstream telemetry target survives: ${name} in ${relative(pkg, path)}`);
    }
  }
}
console.log(`web-ui patch: applied ${EDITS.length} edits to ${basename(ENTRY)}, index.html and ${basename(SERVER)}`);
