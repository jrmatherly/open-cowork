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
const LISTED = ".git/ocw-listed.json"; // the last output of `seal` or `changes`, read in chunks
const BRANCH = ".git/ocw-branch"; // the branch this folder was pushed to; the base describes that branch only
const [cmd, dir, ...args] = process.argv.slice(2);
const gitWith = (options, ...a) =>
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
    { maxBuffer: 1 << 28, stdio: "pipe", ...options },
  );
const git = (...a) => gitWith({}, ...a);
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
// Without its own .git, git would use the repository above the folder.
const loaded = () => {
  if (!fs.existsSync(join(dir, ".git")))
    throw new Error(`${dir} is not a loaded repository`);
};
const chunk = (s, offset) => out([s.length, s.slice(+offset, +offset + CHUNK)]);
// A list can be longer than a shell result: at offset 0 it is made and saved, and each call prints one chunk.
const listed = (make, offset = 0) => {
  const file = join(dir, LISTED);
  if (+offset === 0) {
    const list = JSON.stringify(make());
    fs.writeFileSync(file, list);
  }
  chunk(fs.readFileSync(file, "utf8"), offset);
};
const blobSha = (b) =>
  createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
// The staged bytes, from the working file when it still matches: one git process per file is slow.
const staged = (path, sha) => {
  try {
    const bytes = fs.readFileSync(join(dir, path));
    if (blobSha(bytes) === sha) return bytes;
  } catch {}
  return git("cat-file", "blob", sha);
};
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
    const [path, part, kind, data] = args;
    const file = path === "--tree" ? join(dir, TREE) : inside(path);
    fs.mkdirSync(dirname(file), { recursive: true });
    const bytes =
      kind === "base64"
        ? Buffer.from(data, "base64")
        : Buffer.from(decodeURIComponent(data));
    fs.writeFileSync(file, bytes, { flag: part === "first" ? "w" : "a" });
    out({ ok: true });
  },
  // seal <dir> <offset>: keep the files that match GitHub's hashes, and record them as the base
  seal() {
    listed(seal, args[0]);
  },
  // changes <dir> <offset>: stage everything, and list what differs from the base
  changes() {
    loaded();
    listed(changes, args[0]);
  },
  // cat <dir> <sha> <offset>: one chunk of the text that `changes` listed with this hash
  cat() {
    loaded();
    chunk(utf8(git("cat-file", "blob", args[0])), args[1]);
  },
  // pushed <dir> <branch> (<sha> <path> | - <path>)…: the branch has these files with these hashes now, or (-) no
  // longer has them.
  // Each write is recorded on its own, so the base is what GitHub has even when a push stops partway.
  pushed() {
    loaded();
    const [branch, ...pairs] = args;
    fs.writeFileSync(join(dir, BRANCH), branch);
    let entries = "";
    for (let i = 0; i + 1 < pairs.length; i += 2)
      entries +=
        pairs[i] === "-"
          ? `0 ${"0".repeat(40)}\t${pairs[i + 1]}\0`
          : `100644 ${pairs[i]}\t${pairs[i + 1]}\0`;
    const index = ".git/ocw-index";
    const env = { ...process.env, GIT_INDEX_FILE: index };
    gitWith({ env }, "read-tree", BASE);
    gitWith({ env, input: entries }, "update-index", "-z", "--index-info");
    const tree = gitWith({ env }, "write-tree").toString().trim();
    const commit = git("commit-tree", tree, "-p", BASE, "-m", "On GitHub");
    git("update-ref", BASE, commit.toString().trim());
    out({ ok: true });
  },
};

function seal() {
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
  return { loaded: tree.length - notLoaded.length, notLoaded };
}

/** The entries of a raw diff against the base. */
const diff = (...a) => {
  const raw = git("diff", "--raw", "--no-renames", "--abbrev=40", "-z", ...a)
    .toString()
    .split("\0");
  const entries = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [oldMode, mode, oldSha, sha, status] = raw[i].slice(1).split(" ");
    entries.push({ path: raw[i + 1], oldMode, mode, oldSha, sha, status });
  }
  return entries;
};

const onDisk = (path) =>
  fs.existsSync(join(dir, path)) && !fs.statSync(join(dir, path)).isDirectory();

function changes() {
  git("add", "-A");
  const files = [],
    deletes = [],
    refused = [];
  for (const e of diff("--cached", BASE)) {
    const { path, mode, sha } = e;
    const base = /^0+$/.test(e.oldSha) ? null : e.oldSha;
    const refuse = (why) => refused.push({ path, why });
    // `add` skips an ignored file, so this one was put back, or taken out of Git on purpose: only a person knows.
    if (e.status === "D" && onDisk(path))
      refuse(
        "deleted in Git but still in the folder: `git add -f` it to keep it, or move it out of the folder to delete it on GitHub",
      );
    else if (e.status === "D") deletes.push({ path, base });
    else if (mode === "100755")
      refuse("executable: GitHub's tool would drop the executable bit");
    else if (mode !== "100644")
      refuse("a symbolic link, a submodule or a nested Git repository");
    else if (base !== null && e.oldMode !== mode)
      refuse("its mode changed, which GitHub's tool cannot store");
    else {
      const bytes = staged(path, sha);
      if (bytes.length > MAX_FILE) refuse("larger than 1 MB");
      else if (bytes.includes(0) || utf8(bytes) === null)
        refuse("not UTF-8 text");
      else files.push({ path, base, sha });
    }
  }
  const pushedTo = join(dir, BRANCH);
  const branch = fs.existsSync(pushedTo)
    ? fs.readFileSync(pushedTo, "utf8")
    : null;
  return { branch, files, deletes, refused };
}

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
