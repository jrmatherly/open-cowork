---
name: github-coding
description: Change code in a GitHub repository and open a pull request. Use when someone asks to edit, fix or add code in a GitHub repository.
---

# Change code in a GitHub repository

This workspace has no Git credential, so `git push` and `git clone` of a private repository fail. Do not ask for a token and do not look for one. Use the two scripts below with the `execute` tool. They move the files through the organization's GitHub tools, so you never copy a file's text yourself. Change only the values at the top of a script. Its other lines protect other people's work on GitHub.

If a script says a GitHub tool is unknown, stop. Tell the person to connect GitHub on their connections page, or to ask an administrator for access.

## 1. Load the repository

Replace the values in capital letters and run the script. `BRANCH` is the branch to start from, usually the default branch. `DIR` is a new folder of its own, such as the repository's name. Never use the workspace root: instructions and skills there apply to every chat. For part of a repository, set `only` to a folder path.

```js
const owner = "OWNER", repo = "REPO", ref = "BRANCH", dir = "DIR", only = "";
const gh = tools.tools, q = (s) => "'" + String(s).replaceAll("'", "'\\''") + "'";
const run = async (...a) => {
  const r = await tools.shell({ command: "ocw-repo " + a.map(q).join(" ") });
  if (r.exitCode !== 0) throw new Error(r.output);
  return JSON.parse(r.output);
};
const put = async (path, kind, s) => {
  const size = kind === "base64" ? 80000 : 12000;
  let i = 0;
  do {
    let end = Math.min(i + size, s.length);
    if (kind === "text" && end < s.length && s.charCodeAt(end) >= 0xdc00 && s.charCodeAt(end) <= 0xdfff) end++;
    await run("put", dir, path, i === 0 ? "first" : "more", kind, kind === "text" ? encodeURIComponent(s.slice(i, end)) : s.slice(i, end));
    i = end;
  } while (i < s.length);
};
const paged = async (...a) => {
  for (let s = ""; ; ) {
    const [n, part] = await run(...a, s.length);
    s += part;
    if (s.length >= n) return s;
  }
};
let t = await gh.github_get_repository_tree({ owner, repo, tree_sha: ref, recursive: true });
if (typeof t === "string") t = JSON.parse(t);
if (t.truncated) return "GitHub cannot list this whole repository, so it cannot be loaded.";
const wanted = t.tree.filter((e) => e.type !== "tree" && (only === "" || e.path.startsWith(only + "/")));
if (wanted.length === 0) return "No files under " + only + ". Give a folder path with no slash at the end.";
const blobs = wanted.filter((e) => e.type === "blob" && e.mode !== "120000");
if (blobs.length > 1000) return `${blobs.length} files. Set \`only\` to a folder with at most 1000.`;
await run("start", dir);
let readError, waits = 0;
const one = async (e) => {
  if ((e.size ?? 0) >= 1000000) return;
  let r;
  try {
    r = await gh.github_get_file_contents({ owner, repo, path: e.path, ref: "refs/heads/" + ref });
  } catch (err) {
    if (waits < 30 && /\b429\b|too many requests/i.test(String(err))) return e; // read it again
    readError ??= String(err).slice(0, 300);
    return; // seal names the file in notLoaded
  }
  const res = typeof r === "object" && r !== null ? r.content?.find((c) => c.resource)?.resource : undefined;
  // A wrong result does no harm: seal leaves out a file whose hash differs.
  if (res?.blob) await put(e.path, "base64", res.blob);
  else if (res) await put(e.path, "text", res.text ?? "");
  else if (typeof r === "string") await put(e.path, "text", r.slice(r.indexOf("\n") + 1));
};
// GitHub refuses reads for a moment after about 150 in half a minute.
for (let left = blobs; left.length > 0; ) {
  const busy = (await Promise.all(left.slice(0, 10).map(one))).filter(Boolean);
  left = [...busy, ...left.slice(10)];
  if (busy.length > 0) { waits++; await tools.shell({ command: "sleep 10" }); }
}
await put("--tree", "text", JSON.stringify(blobs.map((e) => [e.path, e.mode, e.sha])));
return { ...JSON.parse(await paged("seal", dir)), links: wanted.filter((e) => !blobs.includes(e)).map((e) => e.path), readError };
```

Tell the person which files are in `notLoaded` and `links`. They are not in the folder. `readError` is the first error from GitHub, if a file could not be read. Without it, a file in `notLoaded` is binary, 1 MB or larger, or changed on GitHub during the load. Do not create files with those names. If the script fails, run it again with a new `DIR`.

## 2. Make the change

Work in the folder with your normal tools. Run the project's own checks. Before you push, run `git add -A && git diff --cached refs/ocw/base` in the folder and read it. It shows new files too. Everything it shows is pushed or refused. A new file that `.gitignore` covers is not in it: `git status --short --ignored` marks it `!!`. If the change needs it, run `git add -f` on it.

## 3. Push and open a pull request

Say in one sentence what you will push, and to which branch. Replace the values in capital letters and run the script. `BRANCH` is the branch you loaded. `NEW-BRANCH` is a new name without a slash. Never push to the default branch.

The person is asked before each write. If they refuse one, stop and ask what they want.

```js
const owner = "OWNER", repo = "REPO", base = "BRANCH", branch = "NEW-BRANCH", dir = "DIR";
const newBranch = true, openPullRequest = true, message = "MESSAGE", title = "TITLE", body = "BODY";
const gh = tools.tools, q = (s) => "'" + String(s).replaceAll("'", "'\\''") + "'";
const run = async (...a) => {
  const r = await tools.shell({ command: "ocw-repo " + a.map(q).join(" ") });
  if (r.exitCode !== 0) throw new Error(r.output);
  return JSON.parse(r.output);
};
const paged = async (...a) => {
  for (let s = ""; ; ) {
    const [n, part] = await run(...a, s.length);
    s += part;
    if (s.length >= n) return s;
  }
};
const c = JSON.parse(await paged("changes", dir));
if (c.refused.length > 0) return { pushed: false, refused: c.refused };
// A retry with nothing left to push may still have to open the pull request.
if (c.files.length + c.deletes.length === 0 && (newBranch || !openPullRequest)) return { pushed: false, nothingChanged: true };
if (newBranch) await gh.github_create_branch({ owner, repo, branch, from_branch: base });
let t = await gh.github_get_repository_tree({ owner, repo, tree_sha: branch, recursive: true });
if (typeof t === "string") t = JSON.parse(t);
if (t.truncated) return "GitHub cannot list this whole repository, so nothing was pushed.";
const now = new Map(t.tree.map((e) => [e.path, e]));
const has = (path) => now.get(path)?.sha ?? null;
// A file that already matches was pushed by an earlier run that stopped partway.
const edits = c.files.filter((f) => has(f.path) !== f.sha), deletes = c.deletes.filter((f) => has(f.path) !== null);
const type = (p) => now.get(p)?.type ?? "tree";
const clash = (p) => now.get(p)?.type === "tree" || p.split("/").some((_, i, s) => i > 0 && type(s.slice(0, i).join("/")) !== "tree");
const refused = edits.filter((f) => clash(f.path)).map((f) => ({ path: f.path, why: "GitHub has a folder at this path, or a file, link or submodule where it needs a folder" }));
if (refused.length > 0) return { pushed: false, refused };
// Every listed edit was loaded with mode 100644, and `push_files` would put that mode back.
const remoded = (f) => edits.includes(f) && f.base !== null && now.get(f.path)?.mode !== "100644";
// What this folder pushed before must be on the branch too, or the pull request would lack it.
const listed = new Set([...c.files, ...c.deletes].map((f) => f.path));
const lost = c.pushed.filter((f) => !listed.has(f.path) && has(f.path) !== f.sha);
const moved = [...[...edits, ...deletes].filter((f) => has(f.path) !== f.base || remoded(f)), ...lost].map((f) => f.path).sort();
if (moved.length > 0) return { pushed: false, changedOnGitHub: moved };
const files = [];
const read = async (f) => ({ path: f.path, content: await paged("cat", dir, f.sha) });
for (let i = 0; i < edits.length; i += 10) files.push(...(await Promise.all(edits.slice(i, i + 10).map(read))));
if (files.length > 0) await gh.github_push_files({ owner, repo, branch, message, files });
// Each write is recorded as soon as GitHub has it, so a retry starts from what is really there.
for (let i = 0; i < c.files.length; i += 50) await run("pushed", dir, ...c.files.slice(i, i + 50).flatMap((f) => [f.sha, f.path]));
for (const f of c.deletes) {
  if (deletes.includes(f)) await gh.github_delete_file({ owner, repo, branch, path: f.path, message: "Delete " + f.path });
  await run("pushed", dir, "-", f.path);
}
return openPullRequest ? await gh.github_create_pull_request({ owner, repo, head: branch, base, title, body }) : { pushed: true };
```

## What a push can answer

- **A pull request.** Give the person its link.
- **`pushed: true`.** The commits are on the branch. Tell the person.
- **`nothingChanged`.** There was nothing to push. Check for a file that `.gitignore` covers. If only the pull request is missing, run the script with `newBranch = false`.
- **`refused`.** These files cannot be pushed safely. This run pushed nothing. Tell the person which files and why. Do not work around it. For a file that is deleted in Git but still in the folder, ask whether to keep or delete it, then do what the reason says.
- **`changedOnGitHub`.** These files on the branch differ from what you loaded. This run pushed nothing. Tell the person which files, and find the cause:
  - You created a file at a path that GitHub already has: one in `notLoaded` or `links`, or one outside `only`. Choose another name.
  - This folder was pushed to another branch before, and this branch lacks those changes. Go on with the earlier branch and `newBranch = false`. For a separate pull request, load the repository into another new folder.
  - Otherwise someone changed them on GitHub. Load the repository again into another new folder, make the change there, and push to another new branch name.
- **An error or a refused prompt partway.** Tell the person. If they want to go on, run the same script with `newBranch = false` if the branch was created. It skips what is already pushed, and it also pushes what you edit or undo in between. If you put back a file that `.gitignore` covers, run `git add -f` on it. Only if `push_files` or `delete_file` itself ended in an error, edit nothing before that run, because GitHub may have made the change.

With `newBranch = true`, a run that answers `refused`, `changedOnGitHub` or that GitHub cannot list the repository may have created the new branch, with no change in it. Use another branch name next time, and tell the person about the empty one.

To add commits to a pull request you opened from this folder, run the script with `newBranch = false` and `openPullRequest = false`. The check for changes on GitHub runs before the person is asked. A commit that someone else makes to that branch while the question waits can be overwritten, so tell the person if others work on the branch.
