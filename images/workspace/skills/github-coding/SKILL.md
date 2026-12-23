---
name: github-coding
description: Change code in a GitHub repository and open a pull request. Use when someone asks to edit, fix or add code in a GitHub repository.
---

# Change code in a GitHub repository

This workspace has no Git credential, so `git push` and `git clone` of a private repository fail. Do not ask for a token and do not look for one. Use the two scripts below with the `execute` tool. They move the files through the organization's GitHub tools, so you never copy a file's text yourself.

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
  for (let i = 0; i === 0 || i < s.length; ) {
    let end = Math.min(i + size, s.length);
    if (kind === "text" && end < s.length && s.charCodeAt(end) >= 0xdc00 && s.charCodeAt(end) <= 0xdfff) end++;
    await run("put", dir, path, i === 0 ? "first" : "more", kind, kind === "text" ? encodeURIComponent(s.slice(i, end)) : s.slice(i, end));
    i = end;
    if (s.length === 0) break;
  }
};
let t = await gh.github_get_repository_tree({ owner, repo, tree_sha: ref, recursive: true });
if (typeof t === "string") t = JSON.parse(t);
if (t.truncated) return "GitHub cannot list this whole repository, so it cannot be loaded.";
const wanted = t.tree.filter((e) => e.type !== "tree" && (only === "" || e.path.startsWith(only + "/")));
const blobs = wanted.filter((e) => e.type === "blob" && e.mode !== "120000");
if (blobs.length > 1000) return `${blobs.length} files. Set \`only\` to a folder with at most 1000.`;
await run("start", dir);
const one = async (e) => {
  if ((e.size ?? 0) >= 1000000) return;
  const r = await gh.github_get_file_contents({ owner, repo, path: e.path, ref: "refs/heads/" + ref });
  const res = typeof r === "object" && r !== null ? r.content?.find((c) => c.resource)?.resource : undefined;
  if (res?.blob) return put(e.path, "base64", res.blob);
  if (res) return put(e.path, "text", res.text ?? "");
  if (typeof r === "string" && !r.includes("[Binary resource ")) return put(e.path, "text", r.slice(r.indexOf("\n") + 1));
};
for (let i = 0; i < blobs.length; i += 10) await Promise.all(blobs.slice(i, i + 10).map(one));
await put("--tree", "text", JSON.stringify(blobs.map((e) => [e.path, e.mode, e.sha])));
return { ...(await run("seal", dir)), links: wanted.filter((e) => !blobs.includes(e)).map((e) => e.path) };
```

Tell the person which files are in `notLoaded` and `links`. They are not in the folder. Do not create files with those names.

## 2. Make the change

Work in the folder with your normal tools. Run the project's own checks. Read `git diff refs/ocw/base` in the folder before you push.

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
const c = await run("changes", dir);
if (c.refused.length > 0) return { pushed: false, refused: c.refused };
if (newBranch) await gh.github_create_branch({ owner, repo, branch, from_branch: base });
let t = await gh.github_get_repository_tree({ owner, repo, tree_sha: branch, recursive: true });
if (typeof t === "string") t = JSON.parse(t);
const now = new Map(t.tree.map((e) => [e.path, e.sha]));
const has = (path) => now.get(path) ?? null;
// A file that already matches was pushed by an earlier run that stopped partway.
const edits = c.files.filter((f) => has(f.path) !== f.sha), deletes = c.deletes.filter((f) => has(f.path) !== null);
const moved = [...edits, ...deletes].filter((f) => has(f.path) !== f.base).map((f) => f.path);
if (t.truncated || moved.length > 0) return { pushed: false, changedOnGitHub: moved };
const files = [];
for (const f of edits) {
  let content = "";
  for (;;) {
    const [n, part] = await run("cat", dir, f.path, content.length);
    content += part;
    if (content.length >= n) break;
  }
  files.push({ path: f.path, content });
}
if (files.length > 0) await gh.github_push_files({ owner, repo, branch, message, files });
for (const f of deletes) await gh.github_delete_file({ owner, repo, branch, path: f.path, message: "Delete " + f.path });
await run("pushed", dir);
return openPullRequest ? await gh.github_create_pull_request({ owner, repo, head: branch, base, title, body }) : { pushed: true };
```

## What a push can answer

- **A pull request.** Give the person its link.
- **`refused`.** GitHub's tool cannot store these files. Nothing was pushed. Tell the person which files and why. Do not work around it.
- **`changedOnGitHub`.** Someone changed these files after you loaded them. Nothing was pushed. Load the repository again into another new folder, make the change there, and push to another new branch name.
- **An error or a refused prompt partway.** Tell the person. If they want to go on, run the same script with `newBranch = false` if the branch was created. It skips what is already pushed.

To add commits to a pull request you opened from this folder, run the script with `newBranch = false` and `openPullRequest = false`.
