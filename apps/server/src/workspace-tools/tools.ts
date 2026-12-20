import { createHash } from "node:crypto";
import { appendAudit, withTx } from "@open-cowork/core";
import { z } from "zod";
import { storable } from "../agents/view.js";
import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { slidingWindow } from "../http/rate-limit.js";
import type { MemberTool, MemberToolCaller } from "../member-tools/mcp.js";
import { EngineError, type PodApi } from "../remote-sessions/engine.js";
import { workspaceRow } from "../workspaces/service.js";
import { askInForce } from "./ask.js";
import {
  DATA_MARKER,
  findFiles,
  type Listing,
  listFiles,
  READ_DEFAULT_BYTES,
  READ_MAX_BYTES,
  readFile,
  readyPod,
  runShell,
  SHELL_TIMEOUT_DEFAULT_S,
  SHELL_TIMEOUT_MAX_S,
  touchWorkspace,
  WRITE_MAX_BYTES,
  writeFile,
} from "./pod.js";

const PER_MINUTE = 60;
const PER_DAY = 3_000;

const plainPath = (s: string) =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it rejects.
  !/[\\%\u0000-\u001f\u007f]/.test(s) &&
  !s.split("/").some((seg) => seg === "." || seg === "..");
const Path = z
  .string()
  .min(1)
  .max(1024)
  .refine(storable)
  .refine(
    plainPath,
    "A path cannot contain . or .. parts, a backslash, a percent sign or control characters.",
  );

const ShellInput = z.strictObject({
  command: z.string().min(1).max(8000).regex(/\S/).refine(storable),
  cwd: Path.optional(),
  timeoutSeconds: z.int().min(1).max(SHELL_TIMEOUT_MAX_S).optional(),
});
const ReadInput = z.strictObject({
  path: Path,
  offset: z.int().min(0).optional(),
  limit: z.int().min(1).max(READ_MAX_BYTES).optional(),
});
const ListInput = z.strictObject({ path: Path.optional() });
const FindInput = z.strictObject({
  query: z.string().trim().min(1).max(200).refine(storable),
  type: z.enum(["file", "directory"]).optional(),
  limit: z.int().min(1).max(200).optional(),
});
const WriteInput = z.strictObject({
  path: Path,
  content: z
    .string()
    .max(WRITE_MAX_BYTES)
    .refine(
      (s) => Buffer.byteLength(s, "utf8") <= WRITE_MAX_BYTES,
      "A file written this way holds at most 64 KiB. Write larger files with a shell command.",
    ),
});

// shortcut: in memory, per replica; two replicas allow twice the rate. Count from a table before running a second replica.
const limiters = new WeakMap<
  () => number,
  { minute: (key: string) => number; day: (key: string) => number }
>();
const limitersFor = (now: () => number) => {
  let l = limiters.get(now);
  if (l === undefined) {
    l = {
      minute: slidingWindow(now, PER_MINUTE, 60_000),
      day: slidingWindow(now, PER_DAY, 86_400_000),
    };
    limiters.set(now, l);
  }
  return l;
};

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const UNAVAILABLE = new HttpError(
  502,
  "workspace_unavailable",
  "Your cloud computer did not answer. Try again in a moment.",
);
const UNREACHABLE = new HttpError(
  503,
  "workspace_unreachable",
  "Your cloud computer could not be reached. Try again in a moment.",
);
const ASK_REFUSALS = {
  no_rule: new HttpError(
    403,
    "ask_rule_missing",
    'An administrator has not turned on "ask before use" for this tool, so it cannot run.',
  ),
  not_applied: new HttpError(
    403,
    "ask_rule_not_applied",
    "Restart OpenWork so it loads your organization's tool rules, then try again in a minute.",
  ),
};

/** T11: one row per accepted call, written before the pod is woken or called. */
async function audit(
  deps: ServerDeps,
  caller: MemberToolCaller,
  action: string,
  after: object,
): Promise<void> {
  const row = await workspaceRow(deps.db, caller.userId);
  const line = await withTx(deps.db, (t) =>
    appendAudit(t, {
      actorSub: caller.userId,
      actorKind: "user",
      action: `workspace_tool.${action}`,
      targetType: "workspace",
      result: "ok",
      ...(row !== undefined && { targetId: row.slug }),
      after,
    }),
  );
  deps.log(line);
}

/** The one wrapper: rate, ask (writes), audit, wake, call, activity, log. */
function podTool<I extends z.ZodType>(spec: {
  action: string;
  description: string;
  input: I;
  write: boolean;
  after(args: z.infer<I>): object;
  act(pod: PodApi, args: z.infer<I>): Promise<string>;
}): MemberTool<I> {
  const name = `workspace_${spec.action}`;
  return {
    name,
    description: spec.description,
    input: spec.input,
    readOnly: !spec.write,
    clients: ["desktop"],
    async run(deps, caller, args) {
      const limit = limitersFor(deps.now);
      if (limit.minute(caller.userId) > 0)
        throw new HttpError(
          429,
          "rate_limited",
          "Too many cloud computer tool calls in the last minute. Wait a minute and try again.",
        );
      if (limit.day(caller.userId) > 0)
        throw new HttpError(
          429,
          "rate_limited",
          "The limit of 3,000 cloud computer tool calls in 24 hours is reached. Try again later.",
        );
      if (spec.write) {
        const ask = await askInForce(deps, caller, name);
        if (ask !== "ok") throw ASK_REFUSALS[ask];
      }
      await audit(deps, caller, spec.action, spec.after(args));
      const started = Date.now();
      let outcome = "ok";
      try {
        const pod = await readyPod(deps, caller.userId).catch((e: unknown) => {
          if (e instanceof HttpError || e instanceof EngineError) throw e;
          // The cluster failed after the audit row; the model still gets a sentence.
          deps.log(
            `workspace-tools: wake ${caller.userId} ${e instanceof Error ? e.name : "error"}`,
          );
          throw UNREACHABLE;
        });
        // Before the call: a pod running a command is in use, and a pod's error answer still counts (D3).
        await touchWorkspace(deps, caller.userId);
        return await spec.act(pod, args);
      } catch (e) {
        if (e instanceof EngineError) {
          outcome = `engine_${e.status}`;
          throw UNAVAILABLE;
        }
        outcome = e instanceof HttpError ? e.code : "error";
        throw e;
      } finally {
        deps.log(
          `workspace-tools: ${name} ${caller.userId} ${outcome} ${Date.now() - started}ms`,
        );
      }
    },
  };
}

const listingText = (l: Listing) =>
  l.entries.length === 0
    ? "Nothing found."
    : [
        ...l.entries.map((e) => `${e.type} ${e.path}`),
        ...(l.more > 0 ? [`… and ${l.more} more.`] : []),
      ].join("\n");
const data = (body: string) => `${DATA_MARKER}\n\n${body}`;

export const WORKSPACE_TOOLS: readonly MemberTool[] = [
  podTool({
    action: "shell",
    description:
      "Run one shell command in the member's own cloud computer and return its output. The command runs in the workspace folder unless cwd is given, stops after timeoutSeconds (30 by default, 120 at most) and cannot take input. The cloud computer may take a minute to start. For longer work, start a cloud task instead.",
    input: ShellInput,
    write: true,
    after: (a) => ({
      commandSha256: sha256(a.command),
      commandBytes: Buffer.byteLength(a.command, "utf8"),
      cwd: a.cwd ?? null,
      timeoutSeconds: a.timeoutSeconds ?? SHELL_TIMEOUT_DEFAULT_S,
    }),
    async act(pod, a) {
      const s = a.timeoutSeconds ?? SHELL_TIMEOUT_DEFAULT_S;
      const r = await runShell(pod, {
        command: a.command,
        ...(a.cwd !== undefined && { cwd: a.cwd }),
        timeoutSeconds: s,
      });
      const head =
        r.status === "exited"
          ? `Exit code: ${r.exit ?? 0}`
          : r.status === "timeout"
            ? `Stopped after ${s} s (timeout).`
            : r.status === "running"
              ? `Stopped: the command was still running after ${s} s.`
              : "Stopped: the command was killed in the cloud computer.";
      return data(`${head}\n\n${r.output}`);
    },
  }),
  podTool({
    action: "read_file",
    description:
      "Read a text file in the member's cloud computer. The path is relative to the workspace folder. Returns up to 64 KiB from byte offset 0 unless offset and limit say otherwise.",
    input: ReadInput,
    write: false,
    after: (a) => ({
      path: a.path,
      offset: a.offset ?? 0,
      limit: a.limit ?? READ_DEFAULT_BYTES,
    }),
    async act(pod, a) {
      const r = await readFile(pod, {
        path: a.path,
        offset: a.offset ?? 0,
        limit: a.limit ?? READ_DEFAULT_BYTES,
      });
      if ("binary" in r)
        return `This is a binary file of ${r.size} bytes; it cannot be shown as text.`;
      if (r.size === 0) return "The file is empty.";
      return data(`Bytes ${r.start}-${r.end} of ${r.size}.\n\n${r.text}`);
    },
  }),
  podTool({
    action: "list_files",
    description:
      "List the files and folders directly inside a folder of the member's cloud computer. Without path, the workspace folder.",
    input: ListInput,
    write: false,
    after: (a) => ({ path: a.path ?? null }),
    act: async (pod, a) => data(listingText(await listFiles(pod, a.path))),
  }),
  podTool({
    action: "find_files",
    description:
      "Find files or folders by name in the member's cloud computer's workspace folder.",
    input: FindInput,
    write: false,
    after: (a) => ({ query: a.query, type: a.type ?? null }),
    act: async (pod, a) =>
      data(
        listingText(
          await findFiles(pod, {
            query: a.query,
            ...(a.type !== undefined && { type: a.type }),
            limit: a.limit ?? 50,
          }),
        ),
      ),
  }),
  podTool({
    action: "write_file",
    description:
      "Write a text file in the member's cloud computer, replacing it if it exists. Missing folders are created. A relative path starts at the workspace folder. At most 64 KiB.",
    input: WriteInput,
    write: true,
    after: (a) => ({
      path: a.path,
      bytes: Buffer.byteLength(a.content, "utf8"),
      contentSha256: sha256(a.content),
    }),
    async act(pod, a) {
      await writeFile(pod, { path: a.path, content: a.content });
      return `Wrote ${Buffer.byteLength(a.content, "utf8")} bytes to ${a.path}.`;
    },
  }),
];

/** D82: the five tools only with the switch on and workspaces running. */
export const workspaceTools = (deps: ServerDeps): readonly MemberTool[] =>
  deps.config.workspaces?.tools === true && deps.workspaces !== undefined
    ? WORKSPACE_TOOLS
    : [];
