import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, test } from "vitest";

const BIN = join(
  import.meta.dirname,
  "../../../../images/workspace/ocw-repo.mjs",
);
let work: string;
let dir: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "ocw-repo-"));
  dir = join(work, "r");
});
const raw = (...a: string[]) =>
  spawnSync("node", [BIN, ...a], { encoding: "utf8" });
const run = (...a: string[]) => {
  const r = raw(...a);
  expect(r.stderr).toBe("");
  return JSON.parse(r.stdout);
};
const sha = (s: string) =>
  execFileSync("git", ["hash-object", "--stdin"], {
    input: s,
    encoding: "utf8",
  }).trim();
const put = (path: string, s: string) =>
  run("put", dir, path, "first", "text", encodeURIComponent(s));
function load(
  files: Record<string, string>,
  mode: Record<string, string> = {},
) {
  run("start", dir);
  for (const [p, s] of Object.entries(files)) put(p, s);
  put(
    "--tree",
    JSON.stringify(
      Object.entries(files).map(([p, s]) => [p, mode[p] ?? "100644", sha(s)]),
    ),
  );
  return run("seal", dir);
}

test("a load keeps the bytes and the executable bit", () => {
  const text = "\ufeffa\r\nb 漢字 😀\n";
  expect(
    load(
      { "a b/it's.txt": text, "run.sh": "#!/bin/sh\n" },
      { "run.sh": "100755" },
    ),
  ).toEqual({ loaded: 2, notLoaded: [] });
  expect(readFileSync(join(dir, "a b/it's.txt"), "utf8")).toBe(text);
  expect(statSync(join(dir, "run.sh")).mode & 0o111).not.toBe(0);
  expect(run("changes", dir)).toEqual({ files: [], deletes: [], refused: [] });
});

test("a file that differs from GitHub's hash is left out and named", () => {
  run("start", dir);
  put("a.txt", "cut sh");
  put(
    "--tree",
    JSON.stringify([
      ["a.txt", "100644", sha("cut short")],
      ["big.bin", "100644", sha("x")],
    ]),
  );
  expect(run("seal", dir)).toEqual({
    loaded: 0,
    notLoaded: ["a.txt", "big.bin"],
  });
  expect(existsSync(join(dir, "a.txt"))).toBe(false);
  expect(run("changes", dir).deletes).toEqual([]);
});

test.each([
  "../x",
  "/etc/x",
  "a/../../x",
  ".git/config",
  "a/.GIT/hooks/pre-commit",
  "a//b",
  "",
])("refuses the path %j", (path) => {
  run("start", dir);
  const r = raw("put", dir, path, "first", "text", "x");
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("refused path");
});

test("start refuses a folder with content", () => {
  load({ "a.txt": "a" });
  expect(raw("start", dir).status).toBe(1);
});

test("changes lists edits, new files and deletes, and leaves ignored files out", () => {
  load({
    "a.txt": "a",
    "old.txt": "old",
    ".gitignore": "out\nkept.log\n",
    "kept.log": "k",
  });
  writeFileSync(join(dir, "a.txt"), "b");
  writeFileSync(join(dir, "new.txt"), "n");
  writeFileSync(join(dir, "out"), "ignored");
  execFileSync("rm", [join(dir, "old.txt")]);
  expect(run("changes", dir)).toEqual({
    files: [
      { path: "a.txt", base: sha("a"), sha: sha("b") },
      { path: "new.txt", base: null, sha: sha("n") },
    ],
    deletes: [{ path: "old.txt", base: sha("old") }],
    refused: [],
  });
  run("pushed", dir);
  expect(run("changes", dir)).toEqual({ files: [], deletes: [], refused: [] });
});

test("changes refuses what GitHub's tool cannot store", () => {
  load({ "run.sh": "#!/bin/sh\n", "a.txt": "a" }, { "run.sh": "100755" });
  writeFileSync(join(dir, "run.sh"), "#!/bin/sh\necho\n");
  writeFileSync(join(dir, "bin"), Buffer.from([0xff, 0xfe, 0]));
  writeFileSync(join(dir, "big"), "x".repeat(1_000_001));
  execFileSync("ln", ["-s", "a.txt", join(dir, "link")]);
  const c = run("changes", dir);
  expect(c.files).toEqual([]);
  expect(c.refused.map((r: { path: string }) => r.path)).toEqual([
    "big",
    "bin",
    "link",
    "run.sh",
  ]);
});

test("cat returns a long file in chunks that join to the same text", () => {
  const text = '漢字 😀 "q"\n'.repeat(3000);
  load({ "a.txt": "a" });
  writeFileSync(join(dir, "a.txt"), text);
  run("changes", dir);
  let got = "";
  for (;;) {
    const [n, part] = run("cat", dir, "a.txt", String(got.length));
    got += part;
    if (got.length >= n) break;
  }
  expect(got).toBe(text);
});

test("a repository's .gitattributes changes neither the bytes nor the hash", () => {
  const files = {
    ".gitattributes": "* text=auto\n*.txt ident\n",
    "a.txt": "a\r\n$Id$\r\n",
  };
  load(files);
  expect(run("changes", dir)).toEqual({ files: [], deletes: [], refused: [] });
  writeFileSync(join(dir, "a.txt"), "b\r\n");
  expect(run("changes", dir).files).toEqual([
    { path: "a.txt", base: sha(files["a.txt"]), sha: sha("b\r\n") },
  ]);
  expect(run("cat", dir, "a.txt", "0")).toEqual([3, "b\r\n"]);
});

test("the repository's own hooks never run", () => {
  load({ "a.txt": "a" });
  const hook = join(dir, ".git/hooks/pre-commit");
  writeFileSync(hook, `#!/bin/sh\ntouch ${join(work, "ran")}\n`, {
    mode: 0o755,
  });
  writeFileSync(join(dir, "a.txt"), "b");
  run("changes", dir);
  run("pushed", dir);
  expect(existsSync(join(work, "ran"))).toBe(false);
});
