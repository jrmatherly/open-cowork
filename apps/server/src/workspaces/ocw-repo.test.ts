import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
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
// In pieces, as the skill does: Linux takes at most 128 KiB in one argument.
const put = (path: string, s: string) => {
  for (let i = 0; i === 0 || i < s.length; i += 12_000)
    run(
      "put",
      dir,
      path,
      i === 0 ? "first" : "more",
      "text",
      encodeURIComponent(s.slice(i, i + 12_000)),
    );
};
const paged = (...a: string[]) => {
  let got = "";
  for (;;) {
    const [n, part] = run(...a, String(got.length));
    got += part;
    if (got.length >= n) return got;
  }
};
const seal = () => JSON.parse(paged("seal", dir));
const changes = () => {
  const { pushed: _, ...listed } = JSON.parse(paged("changes", dir));
  return listed;
};
/** Records everything `changes` lists now. */
const pushed = () => {
  const { files, deletes } = changes();
  for (const f of files) run("pushed", dir, f.sha, f.path);
  for (const d of deletes) run("pushed", dir, "-", d.path);
};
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
  return seal();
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
  expect(changes()).toEqual({ files: [], deletes: [], refused: [] });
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
  expect(seal()).toEqual({
    loaded: 0,
    notLoaded: ["a.txt", "big.bin"],
  });
  expect(existsSync(join(dir, "a.txt"))).toBe(false);
  expect(changes().deletes).toEqual([]);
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

test("a tree entry outside the folder is refused, and that file stays", () => {
  const mine = join(work, "mine.txt");
  writeFileSync(mine, "mine");
  run("start", dir);
  put("--tree", JSON.stringify([["../mine.txt", "100644", sha("x")]]));
  expect(raw("seal", dir, "0").stderr).toContain("refused path");
  expect(existsSync(mine)).toBe(true);
});

test("a moved file is one new file and one delete", () => {
  load({ "a.txt": "a" });
  execFileSync("git", ["-C", dir, "mv", "a.txt", "b.txt"]);
  expect(changes()).toEqual({
    files: [{ path: "b.txt", base: null, sha: sha("a") }],
    deletes: [{ path: "a.txt", base: sha("a") }],
    refused: [],
  });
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
  expect(changes()).toEqual({
    files: [
      { path: "a.txt", base: sha("a"), sha: sha("b") },
      { path: "new.txt", base: null, sha: sha("n") },
    ],
    deletes: [{ path: "old.txt", base: sha("old") }],
    refused: [],
  });
  pushed();
  expect(changes()).toEqual({ files: [], deletes: [], refused: [] });
});

test("changes refuses what GitHub's tool cannot store", () => {
  load({ "run.sh": "#!/bin/sh\n", "a.txt": "a" }, { "run.sh": "100755" });
  writeFileSync(join(dir, "run.sh"), "#!/bin/sh\necho\n");
  writeFileSync(join(dir, "bin"), Buffer.from([0xff, 0xfe]));
  writeFileSync(join(dir, "nul"), "a\0b");
  writeFileSync(join(dir, "big"), "x".repeat(1_000_001));
  execFileSync("ln", ["-s", "a.txt", join(dir, "link")]);
  const c = changes();
  expect(c.files).toEqual([]);
  expect(c.refused.map((r: { path: string }) => r.path)).toEqual([
    "big",
    "bin",
    "link",
    "nul",
    "run.sh",
  ]);
});

test("cat returns a long file in chunks that join to the same text", () => {
  const text = '漢字 😀 "q"\n'.repeat(3000);
  load({ "a.txt": "a" });
  writeFileSync(join(dir, "a.txt"), text);
  changes();
  expect(paged("cat", dir, sha(text))).toBe(text);
});

test("changes lists 600 files completely", () => {
  load({ "a.txt": "a" });
  const names = Array.from(
    { length: 600 },
    (_, i) => `src/some/folder/file-${String(i).padStart(3, "0")}.txt`,
  );
  mkdirSync(join(dir, "src/some/folder"), { recursive: true });
  for (const n of names) writeFileSync(join(dir, n), n);
  expect(changes().files.map((f: { path: string }) => f.path)).toEqual(names);
  // A shell result holds 50 KiB.
  expect(raw("changes", dir, "0").stdout.length).toBeLessThan(50 * 1024);
});

test("an edit staged after changes is not pushed, and the next changes lists it", () => {
  load({ "a.txt": "a" });
  writeFileSync(join(dir, "a.txt"), "b");
  const [listed] = changes().files;
  writeFileSync(join(dir, "a.txt"), "c");
  writeFileSync(join(dir, "late.txt"), "late");
  execFileSync("git", ["-C", dir, "add", "-A"]);
  expect(paged("cat", dir, listed.sha)).toBe("b");
  // Another chat lists the folder while the push waits.
  changes();
  run("pushed", dir, listed.sha, listed.path);
  expect(changes().files).toEqual([
    { path: "a.txt", base: sha("b"), sha: sha("c") },
    { path: "late.txt", base: null, sha: sha("late") },
  ]);
});

test("each write is recorded on its own, so a later revert is a change again", () => {
  load({ "a.txt": "a", "x.txt": "x", "y.txt": "y" });
  writeFileSync(join(dir, "a.txt"), "b");
  writeFileSync(join(dir, "new.txt"), "n");
  rmSync(join(dir, "x.txt"));
  rmSync(join(dir, "y.txt"));
  changes();
  run("pushed", dir, sha("b"), "a.txt", sha("n"), "new.txt");
  run("pushed", dir, "-", "x.txt");
  // GitHub has b, new.txt and y.txt now, and no x.txt.
  writeFileSync(join(dir, "a.txt"), "a");
  writeFileSync(join(dir, "x.txt"), "x");
  rmSync(join(dir, "new.txt"));
  expect(changes()).toEqual({
    files: [
      { path: "a.txt", base: sha("b"), sha: sha("a") },
      { path: "x.txt", base: null, sha: sha("x") },
    ],
    deletes: [
      { path: "new.txt", base: sha("n") },
      { path: "y.txt", base: sha("y") },
    ],
    refused: [],
  });
});

test("changes also lists what the folder pushed before", () => {
  load({ "a.txt": "a", "old.txt": "old" });
  const before = () => JSON.parse(paged("changes", dir)).pushed;
  expect(before()).toEqual([]);
  writeFileSync(join(dir, "a.txt"), "b");
  rmSync(join(dir, "old.txt"));
  pushed();
  expect(before()).toEqual([
    { path: "a.txt", sha: sha("b") },
    { path: "old.txt", sha: null },
  ]);
});

test("a file deleted in Git but still in the folder is refused until someone decides", () => {
  load({ ".gitignore": "*.log\n", "kept.log": "k", "a.txt": "a" });
  rmSync(join(dir, "kept.log"));
  expect(changes().deletes).toEqual([{ path: "kept.log", base: sha("k") }]);
  writeFileSync(join(dir, "kept.log"), "k");
  expect(changes()).toEqual({
    files: [],
    deletes: [],
    refused: [
      { path: "kept.log", why: expect.stringContaining("still in the folder") },
    ],
  });
  execFileSync("git", ["-C", dir, "add", "-f", "kept.log"]);
  expect(changes()).toEqual({ files: [], deletes: [], refused: [] });
});

test("a tracked file that became a folder is a delete and an add", () => {
  load({ a: "a" });
  rmSync(join(dir, "a"));
  mkdirSync(join(dir, "a"));
  writeFileSync(join(dir, "a/b"), "b");
  const want = {
    files: [{ path: "a/b", base: null, sha: sha("b") }],
    deletes: [{ path: "a", base: sha("a") }],
    refused: [],
  };
  expect(changes()).toEqual(want);
  expect(changes()).toEqual(want);
});

test("a load names every file it left out, however many", () => {
  run("start", dir);
  const names = Array.from(
    { length: 1000 },
    (_, i) => `packages/some-package/src/components/folder/file-${i}.tsx`,
  );
  const missing = sha("x");
  put("--tree", JSON.stringify(names.map((n) => [n, "100644", missing])));
  const first = raw("seal", dir, "0").stdout;
  expect(first.length).toBeLessThan(50 * 1024);
  let [n, got] = JSON.parse(first);
  while (got.length < n) got += run("seal", dir, String(got.length))[1];
  expect(JSON.parse(got)).toEqual({ loaded: 0, notLoaded: names });
});

test("a folder that never loaded does not touch the repository above it", () => {
  const git = (...a: string[]) =>
    execFileSync("git", ["-C", work, ...a], { encoding: "utf8" });
  git("init", "-q");
  run("start", dir);
  put("a.txt", "a");
  for (const a of [
    ["changes", dir, "0"],
    ["cat", dir, sha("a"), "0"],
    ["pushed", dir, "-", "a.txt"],
  ]) {
    const r = raw(...a);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("not a loaded repository");
  }
  expect(git("ls-files")).toBe("");
});

test("a repository's .gitattributes changes neither the bytes nor the hash", () => {
  const files = {
    ".gitattributes":
      "* text=auto\n*.txt ident working-tree-encoding=UTF-16LE\n",
    "a.txt": "a\r\n$Id$\r\n",
  };
  load(files);
  expect(changes()).toEqual({ files: [], deletes: [], refused: [] });
  writeFileSync(join(dir, "a.txt"), "b\r\n");
  expect(changes().files).toEqual([
    { path: "a.txt", base: sha(files["a.txt"]), sha: sha("b\r\n") },
  ]);
  expect(run("cat", dir, sha("b\r\n"), "0")).toEqual([3, "b\r\n"]);
});

test("the repository's own hooks never run", () => {
  load({ "a.txt": "a" });
  const hook = join(dir, ".git/hooks/reference-transaction");
  writeFileSync(hook, `#!/bin/sh\ntouch ${join(work, "ran")}\n`, {
    mode: 0o755,
  });
  writeFileSync(join(dir, "a.txt"), "b");
  changes();
  pushed();
  expect(existsSync(join(work, "ran"))).toBe(false);
});
