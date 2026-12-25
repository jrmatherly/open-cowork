import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { expect, test } from "vitest";
import { ENV_NAMES } from "./config/config.js";

// Rules that span the whole repo, so no one package's files show them.
const root = join(import.meta.dirname, "../../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const head = (path: string) => read(path).slice(0, 400);

// Split so this file doesn't match itself.
const MARKER = new RegExp(
  ["Copied from", "(AI-OS-MultiUser|different-ai/openwork) "].join(" "),
);
const CODE_DIRS = ["apps/", "packages/", "deploy/", "images/", ".github/"]; // docs/ and research/ legitimately name ee/ paths

type NoticeRow = { destination: string; source: string; mode: string };

function trackedFiles(): string[] {
  // Untracked but not ignored files count too, so the rules hold before the commit that adds them.
  const out = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: root, encoding: "utf8" },
  );
  return [...new Set(out.split("\0"))].filter(
    (f) => f !== "" && existsSync(join(root, f)),
  );
}

function noticeRows(notice: string): NoticeRow[] {
  return notice.split("\n").flatMap((line) => {
    const m = /^(\S+) \| (\S+) \| (\S.*)$/.exec(line.trim());
    if (!m || m[1] === "destination") return [];
    return [{ destination: m[1] ?? "", source: m[2] ?? "", mode: m[3] ?? "" }];
  });
}

// JSON has no comments and mise.toml's tools reject unknown keys, so NOTICE alone attributes them.
const takesHeader = (path: string) =>
  !path.endsWith(".json") && basename(path) !== "mise.toml";

// The place only: a failure must not copy an address or a name into a public CI log.
function matchLines(path: string, patterns: RegExp[]): string[] {
  return read(path)
    .split("\n")
    .flatMap((line, i) =>
      patterns.some((p) => p.test(line)) ? [`${path}:${i + 1}`] : [],
    );
}

function grepTracked(pattern: RegExp, dirs: string[]): string[] {
  return trackedFiles()
    .filter((f) => dirs.some((d) => f.startsWith(d)))
    .flatMap((f) => matchLines(f, [pattern]));
}

function localScrubPatterns(): RegExp[] {
  const path = join(root, "docs/superpowers/scrub-patterns.txt");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"))
    .map((l) => new RegExp(l));
}

test("NOTICE rows and file headers agree both ways", () => {
  const rows = noticeRows(read("NOTICE"));
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    expect({
      [row.destination]: existsSync(join(root, row.destination)),
    }).toEqual({
      [row.destination]: true,
    });
    if (!takesHeader(row.destination)) continue;
    const top = head(row.destination);
    expect({
      [row.destination]:
        MARKER.test(top) &&
        top.includes(` ${row.source} @ `) &&
        top.includes(`(${row.mode})`),
    }).toEqual({
      [row.destination]: true,
    });
  }
  const headed = trackedFiles().filter(
    (f) => f !== "NOTICE" && MARKER.test(head(f)),
  );
  const destinations = rows.map((r) => r.destination);
  expect(headed.filter((f) => !destinations.includes(f))).toEqual([]);
});

test("no code file references the openwork ee tree", () => {
  expect(
    grepTracked(
      /different-ai\/openwork\/(tree|blob)\/[^/]+\/ee\/|\bee\/apps\/den/,
      CODE_DIRS,
    ),
  ).toEqual([]);
});

test("planning and research are never tracked", () => {
  const tracked = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
  }).split("\0");
  expect(
    tracked.filter(
      (f) => f.startsWith("docs/superpowers/") || f.startsWith("research/"),
    ),
  ).toEqual([]);
});

test("public docs pass the scrub", () => {
  // Generic patterns are committed: private IPv4 ranges and email addresses.
  // Owner-specific patterns live in the local, ignored docs/superpowers/scrub-patterns.txt
  // and apply only when that file exists, so CI runs the generic set.
  const patterns = [
    /\b(10\.\d+|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d+\.\d+\b/,
    // The last label is letters, so a version such as `pnpm@12.27.0` is not an address.
    /[\w.+-]+@[\w-]+(\.[\w-]+)*\.[A-Za-z]{2,}/,
    ...localScrubPatterns(),
  ];
  const hits = trackedFiles()
    .filter((f) => f.startsWith("docs/") || f.endsWith(".md") || f === "NOTICE")
    .flatMap((f) => matchLines(f, patterns));
  expect(hits).toEqual([]);
});

test("every package vitest config merges vitest.base.ts", () => {
  const packages = ["apps", "packages"]
    .filter((dir) => existsSync(join(root, dir)))
    .flatMap((dir) =>
      readdirSync(join(root, dir), { withFileTypes: true })
        .filter(
          (e) =>
            e.isDirectory() &&
            existsSync(join(root, dir, e.name, "package.json")),
        )
        .map((e) => `${dir}/${e.name}`),
    );
  expect(packages.length).toBeGreaterThan(0);
  const missing = packages
    .map((p) => `${p}/vitest.config.ts`)
    .filter(
      (path) =>
        !existsSync(join(root, path)) ||
        !/from "\.\.\/\.\.\/vitest\.base\.js"/.test(read(path)),
    );
  expect(missing).toEqual([]);
});

test("only the shared helpers in packages/core/src/testing create test databases", () => {
  const hits = grepTracked(/freshDatabase\(|create database|drop database/i, [
    "apps/",
    "packages/",
  ]).filter(
    (hit) =>
      !hit.startsWith("packages/core/src/testing/") &&
      !hit.startsWith("packages/core/src/repo-rules.test.ts:") &&
      // Playwright's server, outside Vitest: one database per process, dropped at exit.
      !hit.startsWith("apps/server/src/testing/e2e-server.ts:"),
  );
  expect(hits).toEqual([]);
});

test("docs/setup.md documents exactly the variables in the config schema", () => {
  const section = read("docs/setup.md")
    .split(/^## /m)
    .find((s) => s.startsWith("Environment\n"));
  // The first cell of a table row may name several variables.
  const documented = [...(section ?? "").matchAll(/^\| (`[^|]*)\|/gm)].flatMap(
    ([, cell]) =>
      [...(cell ?? "").matchAll(/`([A-Z][A-Z0-9_]+)`/g)].map((m) => m[1]),
  );
  expect(documented.sort()).toEqual([...ENV_NAMES].sort());
});

test("agent instructions name the OpenWork tag the contract package pins", () => {
  const pinned = /^const REVISION = "(v[\d.]+)";$/m.exec(
    read("packages/contract/scripts/client-paths.mjs"),
  )?.[1];
  expect(pinned).toBeDefined();
  const files = trackedFiles().filter(
    (f) => f === "AGENTS.md" || (f.startsWith(".claude/") && f.endsWith(".md")),
  );
  const named = files.flatMap((f) =>
    // copied-code.md also lists the tags that older copies were taken at.
    [
      ...read(f)
        .replace(/Copies taken earlier at .*? keep/, "")
        .matchAll(/\bv0\.\d+\.\d+\b/g),
    ].map(([tag]) => `${f} ${tag}`),
  );
  expect(named.length).toBeGreaterThan(0);
  expect(named.filter((n) => !n.endsWith(` ${pinned}`))).toEqual([]);
});
