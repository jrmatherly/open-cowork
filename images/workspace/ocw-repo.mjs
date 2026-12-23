#!/usr/bin/env node
// A GitHub repository in the workspace without a Git credential: the agent's script moves files through the
// organization's GitHub tools, and this keeps the local copy, checks it against GitHub's own hashes and lists changes.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join } from "node:path";

const CHUNK = 8_000; // characters; a shell result holds 50 KiB, and JSON spends up to 6 bytes on one
const MAX_FILE = 1_000_000; // GitHub's tool returns no content from 1 MiB up
const BASE = "refs/ocw/base";
const TREE = ".ocw-tree";
const [cmd, dir, ...args] = process.argv.slice(2);
const git = (...a) =>
  execFileSync(
    "git",
    [
      "-C",
      dir,
      "-c",
      "user.name=workspace",
      "-c",
      "user.email=workspace@localhost",
      "-c",
      "core.autocrlf=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgsign=false",
      ...a,
    ],
    { maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] },
  );
const out = (v) => console.log(JSON.stringify(v));
const inside = (p) => {
  if (
    !p ||
    p.startsWith("/") ||
    p
      .split("/")
      .some(
        (s) =>
          s === "" || s === "." || s === ".." || s.toLowerCase() === ".git",
      )
  )
    throw new Error(`refused path: ${p}`);
  return join(dir, p);
};
const blobSha = (b) =>
  createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
const utf8 = (b) => {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);
  } catch {
    return null;
  }
};

const commands = {
  // start <dir>
  start() {
    if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0)
      throw new Error(`${dir} is not empty`);
    fs.mkdirSync(dir, { recursive: true });
    out({ ok: true });
  },
  // put <dir> <path|--tree> <first|more> <text|base64> <chunk>
  put() {
    const [path, part, kind, chunk] = args;
    const file = path === "--tree" ? join(dir, TREE) : inside(path);
    fs.mkdirSync(dirname(file), { recursive: true });
    const bytes =
      kind === "base64"
        ? Buffer.from(chunk, "base64")
        : Buffer.from(decodeURIComponent(chunk));
    fs.writeFileSync(file, bytes, { flag: part === "first" ? "w" : "a" });
    out({ ok: true });
  },
  // seal <dir>: keep the files that match GitHub's hashes, and record them as the base
  seal() {
    const tree = JSON.parse(fs.readFileSync(join(dir, TREE), "utf8"));
    fs.rmSync(join(dir, TREE));
    const notLoaded = [];
    for (const [path, mode, sha] of tree) {
      const file = inside(path);
      if (!fs.existsSync(file) || blobSha(fs.readFileSync(file)) !== sha) {
        fs.rmSync(file, { force: true });
        notLoaded.push(path);
        continue;
      }
      if (mode === "100755") fs.chmodSync(file, 0o755);
    }
    git("init", "-q");
    // Git must store the bytes as they are: a repository's own .gitattributes would change line endings, and the hash.
    fs.mkdirSync(join(dir, ".git/info"), { recursive: true });
    fs.writeFileSync(
      join(dir, ".git/info/attributes"),
      "* -text -ident -filter -working-tree-encoding\n",
    );
    git("add", "-A", "-f");
    git("commit", "-q", "--allow-empty", "-m", "As loaded from GitHub");
    git("update-ref", BASE, "HEAD");
    out({ loaded: tree.length - notLoaded.length, notLoaded });
  },
  // changes <dir>
  changes() {
    git("add", "-A");
    const raw = git(
      "diff",
      "--cached",
      "--raw",
      "--no-renames",
      "--abbrev=40",
      "-z",
      BASE,
    )
      .toString()
      .split("\0");
    const files = [],
      deletes = [],
      refused = [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
      const [oldMode, mode, oldSha, sha, status] = raw[i].slice(1).split(" ");
      const path = raw[i + 1];
      const base = /^0+$/.test(oldSha) ? null : oldSha;
      if (status === "D") {
        deletes.push({ path, base });
        continue;
      }
      if (mode !== "100644") {
        refused.push({
          path,
          why:
            mode === "100755"
              ? "executable: GitHub's tool would drop the executable bit"
              : "a symbolic link, a submodule or a nested Git repository",
        });
        continue;
      }
      if (base !== null && oldMode !== mode) {
        refused.push({
          path,
          why: "its mode changed, which GitHub's tool cannot store",
        });
        continue;
      }
      const bytes = git("cat-file", "blob", sha);
      if (bytes.length > MAX_FILE)
        refused.push({ path, why: "larger than 1 MB" });
      else if (utf8(bytes) === null)
        refused.push({ path, why: "not UTF-8 text" });
      else files.push({ path, base, sha });
    }
    out({ files, deletes, refused });
  },
  // cat <dir> <path> <offset>: the staged text that `changes` listed, one chunk
  cat() {
    const s = utf8(git("cat-file", "blob", `:0:${args[0]}`));
    out([s.length, s.slice(+args[1], +args[1] + CHUNK)]);
  },
  // pushed <dir>: what `changes` last staged is now on GitHub
  pushed() {
    git("commit", "-q", "--allow-empty", "-m", "Pushed to GitHub");
    git("update-ref", BASE, "HEAD");
    out({ ok: true });
  },
};
try {
  if (!commands[cmd] || !dir)
    throw new Error(
      "usage: ocw-repo start|put|seal|changes|cat|pushed <dir> …",
    );
  commands[cmd]();
} catch (e) {
  console.error(`ocw-repo: ${e.stderr?.toString().trim() || e.message}`);
  process.exitCode = 1;
}
