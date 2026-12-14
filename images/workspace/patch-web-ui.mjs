// Patches the web UI that openwork-server bundles, and one server edit (THIRD_PARTY_NOTICES says what changes and why).
// Usage: node patch-web-ui.mjs <openwork-server package dir>. Any miss exits 1 and fails the image build.
import { createHash } from "node:crypto";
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

// The entry chunk is served immutable for a year. A pin's `patched` value may change only in the commit
// that adds a new version key.
const PINS = {
  "0.18.79": {
    stock: "035abe60f590801b913886485d3f84d23fd5bb6da737d6910501d492ffc7b291",
    patched: "9420da6388e25a79bc6bd5729ab4ee3ba7069322a87230adac8cdff159dc0179",
  },
};
const G = "globalThis.__OCW_ANALYTICS__";
// Anchors are string literals only: minified names change with every upstream build.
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
  // The org server's pod mounts org skills read-only at /.claude/skills, so Remove there would fail with EROFS (a 500).
  { file: SERVER, name: "skill-read-only",
    anchor: /(throw new ApiError\(404, "skill_not_found", `Skill not found: \$\{trimmed\}`\);\n  \}\n)(  const skillDir = dirname)/g,
    to: '$1  if (item.path.startsWith("/.claude/skills/")) {\n    throw new ApiError(403, "skill_read_only", "This skill is provided by your organization, so it can\'t be removed here.");\n  }\n$2' },
];
// Scanned in every .js .mjs .html .css .json .map under web/ and dist/, read as latin1. A missing
// web/ or dist/ is an error, not a clean scan. All three ignore case, as the grep in test.sh does.
const FORBIDDEN = [
  ["posthog-key", /phc_[A-Za-z0-9]{20,}/i],
  ["posthog-host", /posthog\.com/i],
  ["sentry-dsn", /https:\/\/[\w.-]+@[\w.-]+(?::\d+)?\/\d+/i],
];
const SCANNED = new Set([".js", ".mjs", ".html", ".css", ".json", ".map"]);

const { version } = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
const pin = PINS[version];
if (!pin) fail(`no pin for openwork-server ${version}`);
// latin1 keeps every byte as it is, so the hashes are of the bytes that ship.
const sha256 = (text) => createHash("sha256").update(text, "latin1").digest("hex");
const files = new Map([ENTRY, "index.html", SERVER].map((f) => [f, readFileSync(join(web, f), "latin1")]));
const checkPin = (kind) => {
  const got = sha256(files.get(ENTRY));
  if (got !== pin[kind]) fail(`${kind} sha256 of ${ENTRY} is ${got}, pinned ${pin[kind]}`);
};

checkPin("stock");
for (const { file, name, anchor, to } of EDITS) {
  const found = files.get(file).match(anchor)?.length ?? 0;
  if (found !== 1) fail(`${name}: expected 1 match in ${file}, found ${found}`);
  files.set(file, files.get(file).replace(anchor, to));
}
checkPin("patched");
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
