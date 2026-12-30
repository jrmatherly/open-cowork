#!/usr/bin/env node
// Lists every org-server path the stock OpenWork desktop calls, from the MIT client source.
// Usage: node scripts/client-paths.mjs <openwork clone> [revision] > client-paths.tsv
// Reads only apps/app, apps/desktop, apps/server and the packages/* they depend on, at one
// revision, with `git grep` and `git show`: never a working tree and never ee/ (hard rule 1).
// Org-server paths are the literals that start with /v1/, /api/auth/ or /api/runtime-config, or
// carry one right after a template's `${base}`; other /api/ paths go to the local OpenCode engine,
// and absolute URLs to other hosts. Literals on comment lines are skipped.
// The method is the call's `method: "X"`, else GET, the default of requestJson in
// apps/app/src/app/lib/den.ts.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

// The tag the desktop in use was built from; drift.mjs PINNED is its commit.
const REVISION = "v0.18.84";
const APPS = ["apps/app", "apps/desktop", "apps/server"];
const NOT_SOURCE = [
  ":!ee",
  ...["*.test.*", "*.spec.*", "*.md", "*.mdx"].map((f) => `:!**/${f}`),
  ...["test", "tests", "__tests__", "fixtures", "mock", "mocks"].map(
    (d) => `:!**/${d}/**`,
  ),
];
const SCOPE = "/(v1/|api/auth/|api/runtime-config)";
const LITERAL = new RegExp(`["'\`}](${SCOPE}[^"'\`\\s]*)(?=["'\`\\s])`, "g");
const COMMENT_LINE = /^\s*(\/\/|\/\*|\*)/;

/** The path a literal names: `${…}` after a slash is a segment, after anything else a suffix. */
function normalize(literal) {
  return literal
    .replace(/\/\$\{[^}]*\}/g, "/:p")
    .replace(/\$\{[^}]*\}/g, "")
    .replace(/\$\{.*$/, "") // an expression cut at its first space or quote
    .replace(/[?#].*$/, "");
}

const METHOD = /method\s*:\s*["'](\w+)["']/y;

/** The method of the call the literal at `index` sits in: up to the call's closing paren. */
function methodAt(text, index) {
  let depth = 0;
  for (let i = index; i < text.length && i < index + 2000; i++) {
    const ch = text[i];
    if (ch === "(" || ch === "{" || ch === "[") depth++;
    else if (ch === ")" || ch === "}" || ch === "]") {
      if (--depth < 0) break;
    } else if (ch === "m") {
      METHOD.lastIndex = i;
      const m = METHOD.exec(text);
      if (m) return m[1].toUpperCase();
    }
  }
  return "GET";
}

// Helpers that set the method themselves, each checked at REVISION: `file#helper` -> method.
// shortcut: a helper not listed here reads as GET; add it when a listed method looks wrong.
const HELPERS = {
  "apps/app/src/app/lib/device-login-flow.ts#request": "POST", // :139
  "apps/desktop/electron/automation-runner.mjs#deliver": "POST", // :1740
  "apps/server/src/extensions/cloud-uploads.ts#postDirectUpload": "POST", // :322
  "apps/server/src/extensions/cloud-uploads.ts#cloudUploadEndpoint": "POST", // :373, the caller's fetch
};

// Literals whose use the scan can't see, each checked at REVISION: `file#path` -> method, or null
// for a literal that is not a request.
const OVERRIDES = {
  // Comparisons and allow-list entries of organizationRequestTarget and requestOrganization, not calls.
  "apps/app/src/app/lib/den.ts#/v1/agent-permissions": null,
  "apps/app/src/app/lib/den.ts#/v1/billing": null,
  "apps/app/src/app/lib/den.ts#/v1/inference-providers/usage": null,
  // An allow-list, not calls.
  "packages/types/src/den/managed-models-policy.ts#/v1/me": null,
  "packages/types/src/den/managed-models-policy.ts#/v1/features": null,
  "packages/types/src/den/managed-models-policy.ts#/v1/org": null,
  "packages/types/src/den/managed-models-policy.ts#/v1/organizations": null,
  "packages/types/src/den/managed-models-policy.ts#/v1/bootstrap/workspace":
    null,
  "apps/app/src/app/lib/den.ts#/v1/computer-terminals/client": "POST", // a constant, :3007; sent at :3009
  "apps/app/src/app/lib/den-telemetry.ts#/v1/telemetry/ingest": "POST", // a constant; :83
  "apps/server/src/extensions/cloud-uploads.ts#/v1/direct-uploads/slack/files":
    "POST", // a constant for postDirectUpload
  "packages/free-auto/src/protocol.ts#/v1/inference/free/credential": "POST", // a constant, :35; apps/server/src/free-auto/service.ts:137
  "packages/types/src/den/private-value-fills.ts#/v1/me/private-value-fills":
    "POST", // a constant, :39; apps/server/src/managed-desktop-policy.ts:674
  "packages/types/src/den/private-value-fills.ts#/v1/me/private-value-events":
    "POST", // a constant, :60; apps/server/src/managed-desktop-policy.ts:678
  "apps/server/src/opencode-plugins/cloud-coding-turn-release.ts#/v1/cloud-coding/gateway/release":
    "POST", // a URL built at :23, fetched at :26
  "apps/server/src/computers/den.ts#/v1/computer-sources": null, // a prefix: see PREFIXED
  "apps/server/src/computers/incoming-runner.ts#/v1/computer-commands/:p": null, // a prefix: see PREFIXED
  "apps/desktop/electron/automation-runner.mjs#/v1/remote-session-requests/:p":
    null, // a prefix: see PREFIXED for /claim; the scan finds /complete at :1808
  "packages/managed-deployments/src/gcp.ts#/v1/managed-deployments/:p/runs/:p/enroll":
    null, // a JWT audience
  "packages/managed-deployments/src/gcp.ts#/v1/managed-deployments/:p/heartbeat":
    null, // a JWT audience
};

// computers/den.ts fetches `${prefix}${path}` (:60): prefix "/v1" for a member, "/v1/computer-sources"
// for a runner (:46-48), and a path with no /v1 of its own, so no literal names the call. Only a runner
// queues and follows commands (:161). incoming-runner.ts builds a command's path once (:120) and
// automation-runner.mjs a request's; each appends the action to it.
const PREFIXED = [
  // The scan sees its GET; `request` also posts to the same constant.
  [
    "POST",
    "/v1/computer-terminals/chat",
    "apps/server/src/computers/native-chat-den.ts:134",
  ],
  ...["/v1", "/v1/computer-sources"].flatMap((prefix) => [
    ["GET", `${prefix}/computers`, "apps/server/src/computers/den.ts:85"],
    [
      "POST",
      `${prefix}/computers/:p/authorize`,
      "apps/server/src/computers/den.ts:151",
    ],
  ]),
  [
    "POST",
    "/v1/computer-sources/computers/:p/commands",
    "apps/server/src/computers/den.ts:171",
  ],
  [
    "GET",
    "/v1/computer-sources/commands/:p",
    "apps/server/src/computers/den.ts:172",
  ],
  ...[
    ["claim", 122],
    ["file", 126],
    ["complete", 127],
  ].map(([action, line]) => [
    "POST",
    `/v1/computer-commands/:p/${action}`,
    `apps/server/src/computers/incoming-runner.ts:${line}`,
  ]),
  [
    "POST",
    "/v1/remote-session-requests/:p/claim",
    "apps/desktop/electron/automation-runner.mjs:2188",
  ],
];

/** One row per (method, path, file:line) in `text`. */
export function pathsIn(file, text) {
  const rows = [];
  let line = 1;
  let counted = 0;
  for (const m of text.matchAll(LITERAL)) {
    for (; counted < m.index; counted++) if (text[counted] === "\n") line++;
    const path = normalize(m[1]);
    if (path.endsWith("/")) continue; // a prefix test (startsWith), not a call
    const lineStart = text.lastIndexOf("\n", m.index) + 1;
    if (COMMENT_LINE.test(text.slice(lineStart, m.index))) continue;
    const override = OVERRIDES[`${file}#${path}`];
    if (override === null) continue;
    const before = text.slice(Math.max(0, m.index - 200), m.index + 1);
    const callee = /(\w+)\(\s*(?:[\w.]+\s*,\s*)*["'`]$/.exec(before)?.[1];
    rows.push([
      override ??
        HELPERS[`${file}#${callee}`] ??
        methodAt(text, m.index + m[0].length),
      path,
      `${file}:${line}`,
    ]);
  }
  return rows;
}

const git = (repo, ...args) =>
  execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 1 << 28,
  });

/** The apps plus every packages/* workspace dependency they reach. */
function sourceDirs(repo, rev) {
  const pkg = (dir) =>
    JSON.parse(git(repo, "show", `${rev}:${dir}/package.json`));
  const byName = new Map(); // package name -> [dir, package.json]
  for (const dir of git(repo, "ls-tree", "-d", "--name-only", rev, "packages/")
    .split("\n")
    .filter(Boolean)) {
    try {
      const p = pkg(dir);
      byName.set(p.name, [dir, p]);
    } catch {} // a folder with no package.json
  }
  const dirs = new Set(APPS);
  const queue = APPS.map(pkg);
  while (queue.length > 0) {
    const p = queue.shift();
    for (const name of Object.keys({
      ...p.dependencies,
      ...p.devDependencies,
    })) {
      const [dir, dep] = byName.get(name) ?? [];
      if (dir && !dirs.has(dir)) {
        dirs.add(dir);
        queue.push(dep);
      }
    }
  }
  return [...dirs].sort();
}

function clientPaths(repo, rev = REVISION) {
  const dirs = sourceDirs(repo, rev);
  const files = git(
    repo,
    "grep",
    "-l",
    "-E",
    `["'\`}]${SCOPE}`,
    rev,
    "--",
    ...dirs,
    ...NOT_SOURCE,
  )
    .split("\n")
    .filter(Boolean)
    .map((f) => f.slice(rev.length + 1));
  const rows = [
    ...files.flatMap((f) => pathsIn(f, git(repo, "show", `${rev}:${f}`))),
    ...PREFIXED,
  ];
  rows.sort((a, b) => `${a[1]} ${a[0]}`.localeCompare(`${b[1]} ${b[0]}`));
  return {
    commit: git(repo, "rev-parse", `${rev}^{commit}`).trim(),
    dirs,
    rows,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [repo, rev = REVISION] = process.argv.slice(2);
  if (!repo) {
    console.error("usage: client-paths.mjs <openwork clone> [revision]");
    process.exit(2);
  }
  const { commit, dirs, rows } = clientPaths(repo, rev);
  console.log(
    `# Generated by scripts/client-paths.mjs from ${rev} (${commit}).`,
  );
  console.log(`# Sources: ${dirs.join(" ")}`);
  console.log("# method\tpath\tsource");
  for (const r of rows) console.log(r.join("\t"));
}
