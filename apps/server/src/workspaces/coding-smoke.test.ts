// Runs the GitHub coding skill's scripts in a real OpenCode against stub model and GitHub tools:
// set OPENCODE_BIN to an OpenCode 2.6.4 binary.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text as bodyText } from "node:stream/consumers";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { buildWorkspaceOpenCodeConfig } from "./opencode-config.js";

const BIN = process.env.OPENCODE_BIN;
const IMAGE = join(import.meta.dirname, "../../../../images/workspace");

type File = { bytes: Buffer; mode: string };
type Files = Record<string, File>;
type Args = {
  owner: string;
  branch: string;
  from_branch: string;
  tree_sha: string;
  ref: string;
  path: string;
  files: { path: string; content: string }[];
};
type Message = { role: string; content: unknown };

const file = (content: string | Buffer, mode = "100644"): File => ({
  bytes: Buffer.from(content),
  mode,
});
const sha = (b: Buffer) =>
  createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");

const MAIN: Files = {
  "README.md": file("# Demo\n"),
  "src/app.ts": file("export const greeting = 'hello';\n"),
  "src/big.txt": file('line é "q" \\ 漢字 😀\n'.repeat(9000)),
  "run.sh": file("#!/bin/sh\necho hi\n", "100755"),
  "crlf.txt": file("a\r\nb\r\n"),
  "bom.txt": file("\ufeffbom\n"),
  empty: file(""),
  "it's a file.md": file("x"),
  "logo.png": file(
    Buffer.concat([
      Buffer.from("89504e470d0a1a0a", "hex"),
      randomBytes(200_000),
    ]),
  ),
  "old.txt": file("old\n"),
  ".gitattributes": file("* text=auto\n*.txt ident\n"),
  ".gitignore": file("node_modules\nkept.log\n"),
  "kept.log": file("tracked though ignored\n"),
  "talks-of.md": file("[Binary resource x] is only text here\n"),
  link: file("README.md", "120000"),
};
const EDIT = [
  "cd r",
  "sed -i.bak s/hello/goodbye/ src/app.ts",
  "rm src/app.ts.bak old.txt",
  "printf 'tail 漢\\n' >> src/big.txt",
  "printf 'c\\r\\n' >> crlf.txt",
  "mkdir node_modules",
  "echo x > node_modules/x",
  "echo new > new.md",
].join(" && ");
const { "old.txt": _, ...KEPT } = MAIN;
const WANT: Files = {
  ...KEPT,
  "src/app.ts": file("export const greeting = 'goodbye';\n"),
  "src/big.txt": file(`${MAIN["src/big.txt"]?.bytes}tail 漢\n`),
  "crlf.txt": file("a\r\nb\r\nc\r\n"),
  "new.md": file("new\n"),
};

const TOOLS = [
  "get_repository_tree",
  "get_file_contents",
  "create_branch",
  "push_files",
  "delete_file",
  "create_pull_request",
];

/** The skill's two scripts, with their capital-letter values filled in. */
async function scripts(): Promise<{ load: string; push: string }> {
  const md = await readFile(
    join(IMAGE, "skills/github-coding/SKILL.md"),
    "utf8",
  );
  const [load = "", push = ""] = [...md.matchAll(/```js\n([\s\S]*?)```/g)].map(
    ([, code = ""]) =>
      Object.entries({
        OWNER: "o",
        REPO: "r",
        BRANCH: "main",
        "NEW-BRANCH": "fix",
        DIR: "r",
        MESSAGE: "m",
        TITLE: "t",
        BODY: "b",
      }).reduce((s, [k, v]) => s.replaceAll(`"${k}"`, `"${v}"`), code),
  );
  return { load, push };
}

/** One chat that makes `steps`' tool calls in order; what GitHub was asked, and what the model was told. */
async function chat(
  steps: [string, object][],
  opts: {
    structured?: boolean;
    prompt?: boolean;
    moved?: Files;
    pushFails?: boolean;
    deleteFails?: boolean;
    readFails?: string;
    busy?: number;
    /** The branch whose tree GitHub cuts short. */
    truncated?: string;
    /** The branch goes back to main once its pull request is open. */
    reset?: boolean;
  } = {},
) {
  // GitHub's hosted server sends text and resource content only.
  const { structured = false } = opts;
  const branches: Record<string, Files> = { main: { ...MAIN } };
  const calls: string[] = [];
  const requests: string[] = [];
  let messages: Message[] = [];
  let deleteFails = opts.deleteFails === true;
  let pushFails = opts.pushFails === true;
  let busy = opts.busy ?? 0;

  const answer = (o: object) => ({
    content: [{ type: "text", text: JSON.stringify(o) }],
    ...(structured && { structuredContent: o }),
  });
  const github = (name: string, a: Args): object => {
    const on = branches[a.branch] ?? {};
    switch (name) {
      case "get_repository_tree":
        return answer({
          truncated: opts.truncated === a.tree_sha,
          tree: [
            { path: "src", type: "tree", mode: "040000", sha: "x" },
            ...Object.entries(branches[a.tree_sha] ?? {}).map(([path, f]) => ({
              path,
              type: "blob",
              mode: f.mode,
              sha: sha(f.bytes),
              size: f.bytes.length,
            })),
          ],
        });
      case "get_file_contents": {
        if (busy-- > 0)
          return {
            content: [{ type: "text", text: "429: too many requests" }],
            isError: true,
          };
        if (a.path === opts.readFails)
          return { content: [{ type: "text", text: "boom" }], isError: true };
        const bytes =
          branches[a.ref.replace("refs/heads/", "")]?.[a.path]?.bytes ??
          Buffer.alloc(0);
        const png = a.path.endsWith(".png");
        const content = [
          {
            type: "text",
            text: `successfully downloaded file (SHA: ${sha(bytes)})`,
          },
          {
            type: "resource",
            resource: {
              uri: `repo://o/r/contents/${a.path}`,
              ...(png
                ? { mimeType: "image/png", blob: bytes.toString("base64") }
                : {
                    mimeType: "text/plain; charset=utf-8",
                    text: bytes.toString(),
                  }),
            },
          },
        ];
        return {
          content,
          ...(structured && { structuredContent: { content } }),
        };
      }
      case "create_branch":
        branches[a.branch] = {
          ...branches[a.from_branch],
          ...opts.moved,
        };
        return answer({ ref: a.branch });
      case "push_files":
        for (const f of a.files) on[f.path] = file(f.content);
        if (pushFails) {
          pushFails = false;
          return { content: [{ type: "text", text: "boom" }], isError: true };
        }
        return answer({ ref: a.branch });
      case "delete_file":
        if (deleteFails) {
          deleteFails = false;
          return { content: [{ type: "text", text: "boom" }], isError: true };
        }
        delete on[a.path];
        return answer({});
      default:
        if (opts.reset) branches.fix = { ...branches.main };
        return answer({ url: "https://github.example/pull/1" });
    }
  };

  const stub = createServer(async (req, res) => {
    const raw = await bodyText(req);
    const body = raw === "" ? {} : JSON.parse(raw);
    if (req.url === "/mcp/agent/connections/tools") {
      if (body.id === undefined) return res.writeHead(202).end();
      const reply = (r: object) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, ...r }));
      };
      if (body.method === "initialize")
        return reply({
          result: {
            protocolVersion: body.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "stub", version: "1" },
          },
        });
      if (body.method === "tools/list")
        return reply({
          result: {
            tools: TOOLS.map((t) => ({
              name: `github_${t}`,
              inputSchema: { type: "object" },
            })),
          },
        });
      if (body.method !== "tools/call")
        return reply({ error: { code: -32601, message: "Method not found" } });
      const name = String(body.params.name).replace("github_", "");
      calls.push(name);
      return reply({ result: github(name, body.params.arguments) });
    }
    if (req.url !== "/llm/v1/chat/completions") return res.writeHead(404).end();
    requests.push(raw);
    messages = body.messages;
    const done = messages.filter((m) => m.role === "tool").length;
    const step = steps[done];
    const chunk = (delta: object, finish_reason: string | null) =>
      res.write(
        `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m1", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
      );
    res.writeHead(200, { "content-type": "text/event-stream" });
    chunk(
      step
        ? {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                index: 0,
                id: `call_${done}`,
                type: "function",
                function: { name: step[0], arguments: JSON.stringify(step[1]) },
              },
            ],
          }
        : { role: "assistant", content: "Done." },
      null,
    );
    chunk({}, step ? "tool_calls" : "stop");
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((ok) => stub.listen(0, "127.0.0.1", ok));
  const { port } = stub.address() as AddressInfo;

  const dir = await mkdtemp(join(tmpdir(), "coding-smoke-"));
  try {
    for (const d of ["work", "home", "bin"]) await mkdir(join(dir, d));
    await copyFile(join(IMAGE, "ocw-repo.mjs"), join(dir, "bin/ocw-repo"));
    const config = JSON.parse(
      JSON.stringify(
        buildWorkspaceOpenCodeConfig(
          {
            publicUrl: "http://127.0.0.1:8080",
            models: ["m1"],
            published: null,
            toolsEnabled: true,
          },
          () => {},
        ),
      )
        .replace(/\{file:[^}]*\}/g, "stub")
        .replaceAll("/data/workspace", join(dir, "work"))
        // The workload port the config puts on publicUrl's host.
        .replaceAll(":10444/", `:${port}/`),
    );
    // The web search plugin's file is only in a pod.
    delete config.websearch;
    delete config.plugins;
    // A run with nobody present cannot answer a prompt, so only the prompt case keeps the policy.
    if (!opts.prompt)
      config.policies = config.policies.filter(
        (p: { action: string }) => p.action !== "experimental.tool.auto",
      );
    await promisify(execFile)(
      BIN as string,
      ["run", "--standalone", "--title=t", "--model", "ocw-llms/m1", "go"],
      {
        cwd: join(dir, "work"),
        timeout: 60_000,
        env: {
          PATH: `${join(dir, "bin")}:${process.env.PATH}`,
          HOME: join(dir, "home"),
          OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
          OPENCODE_CONFIG_PROJECT_DISABLE: "1",
          OPENCODE_DB: join(dir, "opencode.db"),
          XDG_CONFIG_HOME: join(dir, "xdg/config"),
          XDG_DATA_HOME: join(dir, "xdg/data"),
          XDG_CACHE_HOME: join(dir, "xdg/cache"),
          XDG_STATE_HOME: join(dir, "xdg/state"),
        },
      },
    );
  } finally {
    await new Promise((ok) => stub.close(ok));
    await rm(dir, { recursive: true, force: true });
  }
  return {
    branch: branches.fix,
    calls,
    count: (name: string) => calls.filter((c) => c === name).length,
    requests,
    results: messages
      .filter((m) => m.role === "tool")
      .map((m) =>
        typeof m.content === "string" ? m.content : JSON.stringify(m.content),
      ),
  };
}

/** Loads, runs `command` in the workspace's shell, then pushes. */
const edited = (
  { load, push }: { load: string; push: string },
  command = EDIT,
): [string, object][] => [
  ["execute", { code: load }],
  ["shell", { command }],
  ["execute", { code: push }],
];

const shown = (files: Files | undefined) =>
  Object.fromEntries(
    Object.entries(files ?? {}).map(([p, f]) => [
      p,
      `${f.mode} ${sha(f.bytes)}`,
    ]),
  );
const WRITES = ["push_files", "delete_file", "create_pull_request"];

test.skipIf(!BIN).each([
  { structured: true, notLoaded: [] },
  { structured: false, notLoaded: ["logo.png"] },
])(
  "loads a repository, pushes exactly the change and opens one pull request (structured results: $structured)",
  async ({ structured, notLoaded }) => {
    const { load, push } = await scripts();
    const r = await chat(edited({ load, push }), { structured });
    expect(JSON.parse(r.results[0] ?? "")).toEqual({
      loaded: Object.keys(MAIN).length - 1 - notLoaded.length,
      notLoaded,
      links: ["link"],
    });
    expect(shown(r.branch)).toEqual(shown(WANT));
    expect(r.results[2]).toContain("https://github.example/pull/1");
    expect(r.count("create_pull_request")).toBe(1);
    expect(r.requests.some((q) => q.includes("漢字"))).toBe(false);
  },
  90_000,
);

test.skipIf(!BIN)(
  "pushes more files than one chunk of the list holds",
  async () => {
    const { load, push } = await scripts();
    const r = await chat([
      ["execute", { code: load }],
      [
        "shell",
        {
          command:
            "cd r && for i in $(seq 1 150); do echo $i > file-$i.txt; done",
        },
      ],
      ["execute", { code: push }],
    ]);
    const added = Array.from({ length: 150 }, (_, i) => [
      `file-${i + 1}.txt`,
      file(`${i + 1}\n`),
    ]);
    expect(shown(r.branch)).toEqual(
      shown({ ...MAIN, ...Object.fromEntries(added) }),
    );
    expect(r.count("push_files")).toBe(1);
  },
  90_000,
);

test.skipIf(!BIN).each<{ what: string; moved: Files }>([
  { what: "changed", moved: { "src/app.ts": file("theirs\n") } },
  {
    what: "changed and is deleted here",
    moved: { "old.txt": file("theirs\n") },
  },
  { what: "is new there too", moved: { "new.md": file("theirs\n") } },
  {
    what: "became executable",
    moved: {
      "src/app.ts": file("export const greeting = 'hello';\n", "100755"),
    },
  },
])(
  "refuses to push over a file that $what on GitHub",
  async ({ moved }) => {
    const { load, push } = await scripts();
    const r = await chat(edited({ load, push }), { moved });
    expect(JSON.parse(r.results[2] ?? "")).toEqual({
      pushed: false,
      changedOnGitHub: Object.keys(moved),
    });
    expect(r.calls.filter((c) => WRITES.includes(c))).toEqual([]);
  },
  90_000,
);

test.skipIf(!BIN)(
  "refuses a changed executable before any write",
  async () => {
    const { load, push } = await scripts();
    const r = await chat(
      edited({ load, push }, `${EDIT} && echo more >> run.sh`),
    );
    expect(JSON.parse(r.results[2] ?? "").refused).toEqual([
      expect.objectContaining({ path: "run.sh" }),
    ]);
    expect(
      r.calls.filter((c) => c === "create_branch" || WRITES.includes(c)),
    ).toEqual([]);
  },
  90_000,
);

test.skipIf(!BIN)(
  "refuses a path where GitHub has a link or file as its folder, or a folder",
  async () => {
    const swap = [
      "cd r",
      "mkdir link",
      "echo x > link/b.md",
      "rm -r README.md src",
      "mkdir README.md",
      "echo x > README.md/b.md",
      "echo x > src",
    ].join(" && ");
    const r = await chat(edited(await scripts(), swap));
    const why = expect.stringContaining("GitHub has");
    expect(JSON.parse(r.results[2] ?? "")).toEqual({
      pushed: false,
      refused: ["README.md/b.md", "link/b.md", "src"].map((path) => ({
        path,
        why,
      })),
    });
    expect(r.calls.filter((c) => WRITES.includes(c))).toEqual([]);
  },
  90_000,
);

test.skipIf(!BIN)(
  "a push stops when GitHub cannot list the whole branch",
  async () => {
    const { load, push } = await scripts();
    const r = await chat(edited({ load, push }), { truncated: "fix" });
    expect(r.results[2]).toContain("cannot list this whole repository");
    expect(r.calls.filter((c) => WRITES.includes(c))).toEqual([]);
  },
  90_000,
);

test.skipIf(!BIN)(
  "a file that cannot be read is named and the rest loads",
  async () => {
    const { load } = await scripts();
    const r = await chat([["execute", { code: load }]], {
      readFails: "src/app.ts",
    });
    expect(JSON.parse(r.results[0] ?? "")).toMatchObject({
      loaded: Object.keys(MAIN).length - 3,
      notLoaded: ["src/app.ts", "logo.png"],
      readError: expect.stringContaining("boom"),
    });
  },
  90_000,
);

test.skipIf(!BIN)(
  "a load waits when GitHub is busy, and loads every file",
  async () => {
    const { load } = await scripts();
    const r = await chat(
      [["execute", { code: load.replace("sleep 10", "sleep 1") }]],
      { busy: 15 },
    );
    expect(JSON.parse(r.results[0] ?? "")).toEqual({
      loaded: Object.keys(MAIN).length - 2,
      notLoaded: ["logo.png"],
      links: ["link"],
    });
  },
  90_000,
);

test.skipIf(!BIN)(
  "a load ends when GitHub stays busy",
  async () => {
    const { load } = await scripts();
    const r = await chat(
      [["execute", { code: load.replace("sleep 10", "true") }]],
      { busy: 1e9 },
    );
    expect(JSON.parse(r.results[0] ?? "")).toMatchObject({
      loaded: 0,
      readError: expect.stringContaining("429"),
    });
  },
  90_000,
);

test.skipIf(!BIN)(
  "a push that stopped partway finishes on the next run",
  async () => {
    const { load, push } = await scripts();
    const r = await chat(
      [
        ...edited({ load, push }),
        [
          "execute",
          { code: push.replace("newBranch = true", "newBranch = false") },
        ],
      ],
      { deleteFails: true },
    );
    expect(r.results[2]).toContain("boom");
    expect(shown(r.branch)).toEqual(shown(WANT));
    expect(r.count("push_files")).toBe(1);
    expect(r.count("create_pull_request")).toBe(1);
  },
  90_000,
);

test.skipIf(!BIN).each([
  { what: "another branch", next: { '"fix"': '"fix2"' }, reset: false },
  {
    what: "the same branch after it was reset",
    next: { "newBranch = true": "newBranch = false" },
    reset: true,
  },
])(
  "refuses $what, which lacks what the folder pushed before",
  async ({ next, reset }) => {
    const { load, push } = await scripts();
    const again = Object.entries(next).reduce(
      (s, [a, b]) => s.replace(a, b),
      push,
    );
    const r = await chat(
      [
        ...edited({ load, push }),
        ["shell", { command: "echo two > r/two.md" }],
        ["execute", { code: again }],
      ],
      { reset },
    );
    expect(JSON.parse(r.results[4] ?? "")).toEqual({
      pushed: false,
      changedOnGitHub: [
        "crlf.txt",
        "new.md",
        "old.txt",
        "src/app.ts",
        "src/big.txt",
      ],
    });
    expect(r.count("push_files")).toBe(1);
    expect(r.count("create_pull_request")).toBe(1);
  },
  90_000,
);

test.skipIf(!BIN)(
  "a push with nothing to push says so and writes nothing",
  async () => {
    const { load, push } = await scripts();
    const r = await chat([
      ...edited({ load, push }, "echo x > r/kept.log.tmp && rm r/kept.log.tmp"),
      [
        "execute",
        {
          code: push
            .replace("newBranch = true", "newBranch = false")
            .replace("openPullRequest = true", "openPullRequest = false"),
        },
      ],
    ]);
    for (const i of [2, 3])
      expect(JSON.parse(r.results[i] ?? "")).toEqual({
        pushed: false,
        nothingChanged: true,
      });
    expect(
      r.calls.filter((c) => c === "create_branch" || WRITES.includes(c)),
    ).toEqual([]);
  },
  90_000,
);

test.skipIf(!BIN)(
  "a push whose answer was lost is not repeated, and the next commit goes on top",
  async () => {
    const { load, push } = await scripts();
    const more = push.replace("newBranch = true", "newBranch = false");
    const r = await chat(
      [
        ...edited({ load, push }),
        ["execute", { code: more }],
        ["shell", { command: "echo more >> r/new.md" }],
        [
          "execute",
          {
            code: more.replace(
              "openPullRequest = true",
              "openPullRequest = false",
            ),
          },
        ],
      ],
      { pushFails: true },
    );
    expect(r.results[2]).toContain("boom");
    expect(JSON.parse(r.results[5] ?? "")).toEqual({ pushed: true });
    expect(shown(r.branch)).toEqual(
      shown({ ...WANT, "new.md": file("new\nmore\n") }),
    );
    expect(r.count("push_files")).toBe(2);
    expect(r.count("create_pull_request")).toBe(1);
  },
  90_000,
);

test.skipIf(!BIN)(
  "a load stops when GitHub cannot list the whole repository",
  async () => {
    const { load } = await scripts();
    const r = await chat([["execute", { code: load }]], { truncated: "main" });
    expect(r.results[0]).toContain("cannot list this whole repository");
    expect(r.count("get_file_contents")).toBe(0);
  },
  90_000,
);

test.skipIf(!BIN)(
  "a load says when `only` matches no file",
  async () => {
    const { load } = await scripts();
    const r = await chat([
      ["execute", { code: load.replace('only = ""', 'only = "src/"') }],
    ]);
    expect(r.results[0]).toContain("No files under");
  },
  90_000,
);

test.skipIf(!BIN)(
  "what is undone after a push that stopped partway is undone on GitHub too",
  async () => {
    const { load, push } = await scripts();
    const undo =
      "cd r && rm new.md && echo \"export const greeting = 'hello';\" > src/app.ts";
    const r = await chat(
      [
        ...edited({ load, push }),
        ["shell", { command: undo }],
        [
          "execute",
          { code: push.replace("newBranch = true", "newBranch = false") },
        ],
      ],
      { deleteFails: true },
    );
    const { "new.md": _new, ...rest } = WANT;
    expect(shown(r.branch)).toEqual(
      shown({ ...rest, "src/app.ts": MAIN["src/app.ts"] as File }),
    );
    expect(r.count("create_pull_request")).toBe(1);
  },
  90_000,
);

test.skipIf(!BIN)(
  "the workspace's policy asks before a GitHub write and not before a read",
  async () => {
    const { load, push } = await scripts();
    const r = await chat(edited({ load, push }), { prompt: true });
    expect(r.results[2]).toContain("cannot ask the user for permission");
    expect(r.results[2]).toContain("github_create_branch");
    expect(new Set(r.calls)).toEqual(
      new Set(["get_repository_tree", "get_file_contents"]),
    );
  },
  90_000,
);
