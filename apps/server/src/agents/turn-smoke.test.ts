// Runs a real OpenCode against a stub model: set OPENCODE_BIN to an OpenCode 2.6.4 binary.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { json } from "node:stream/consumers";
import { promisify } from "node:util";
import { crc32 } from "node:zlib";
import type { V1Container, V1Secret } from "@kubernetes/client-node";
import type { Config } from "@open-cowork/core";
import { testAutomationsConfig, testConfig } from "@open-cowork/core/testing";
import { afterAll, beforeAll, expect, test } from "vitest";
import { renderCronJob, renderSecret } from "../automations/render.js";
import type { AutomationRow } from "../automations/schema.js";
import { helperRpc } from "../mcp/helper-rpc.js";
import {
  EMPTY_CATALOG,
  type SkillCatalog,
  skillFileUrl,
  skillUrl,
} from "../skills/catalog.js";
import { testSkill } from "../testing/agents.js";
import { IN_CLOUD } from "../testing/automation-row.js";
import { IMAGE_PIECE_BYTES } from "./images.js";
import { AGENT_PLUGIN_JS, AGENT_TOOLS } from "./plugin.js";
import { changeOf } from "./requests.js";
import { AGENT_SKILLS_PLUGIN_JS } from "./skills-plugin.js";
import { parseTurnOutput, type ToolCall } from "./turn-output.js";
import {
  fitMemory,
  renderTurnJob,
  renderTurnSecret,
  type TurnInput,
} from "./turn-render.js";

const BIN = process.env.OPENCODE_BIN;
const PORT = 10444; // the workload port renderOpencodeConfig puts on publicUrl's host
const MODEL_KEY = "canary-model-key";
const MCP_TOKEN = "canary-mcp-token";

type Msg = { role: string; content: unknown };
type Seen = { system: string; tools: string[]; messages: Msg[] };

const textOf = (m: Msg) =>
  typeof m.content === "string"
    ? m.content
    : ((m.content as { text?: string }[] | null) ?? [])
        .map((p) => p.text ?? "")
        .join("");

const seen: Seen[] = [];
let stub: Server;
let dir: string;
/** Set: the model answers 400 to any request that holds this text. */
let refused: string | undefined;
/** Set: the tools server answers as our helper with these skills, instead of `echo`. */
let catalog: SkillCatalog | undefined;

/** The org's tools server, with one tool. */
function answerMcp(
  m: { id?: number; method?: string; params?: { protocolVersion?: string } },
  res: ServerResponse,
) {
  if (m.id === undefined) return res.writeHead(202).end();
  if (catalog) {
    const { status, body } = helperRpc(m, catalog);
    res.writeHead(status, { "content-type": "application/json" });
    return res.end(JSON.stringify(body));
  }
  const result =
    m.method === "initialize"
      ? {
          protocolVersion: m.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "stub", version: "1" },
        }
      : m.method === "tools/list"
        ? { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
        : { content: [{ type: "text", text: "The echo tool ran." }] };
  res.writeHead(200, { "content-type": "application/json" });
  return res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
}

/**
 * An OpenAI-compatible stream: "make a routine" and "remember this" get a tool call, `call: [name, args]`
 * gets that call, a tool result gets "Sent.".
 */
function startStub() {
  stub = createServer(async (req, res) => {
    const body = (await json(req).catch(() => null)) as {
      messages?: Msg[];
      tools?: { function?: { name?: string } }[];
    } | null;
    if (req.method === "POST" && req.url === "/mcp/agent/connections/tools") {
      answerMcp(body as Parameters<typeof answerMcp>[0], res);
      return;
    }
    if (req.method !== "POST" || req.url !== "/llm/v1/chat/completions") {
      res.writeHead(404).end();
      return;
    }
    const messages = body?.messages ?? [];
    const tools = (body?.tools ?? []).flatMap((t) => t.function?.name ?? []);
    seen.push({
      system: messages
        .filter((m) => m.role === "system")
        .map(textOf)
        .join("\n"),
      tools,
      messages,
    });
    if (refused && JSON.stringify(messages).includes(refused)) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            message: "this model does not support image input",
            type: "invalid_request_error",
          },
        }),
      );
      return;
    }
    // Decide on the last message only: the session carries earlier tests' tool results.
    const toolResult = messages.at(-1)?.role === "tool";
    const last = textOf(
      messages.filter((m) => m.role === "user").at(-1) ?? {
        role: "user",
        content: "",
      },
    );
    const call = (name: string | undefined, args: object) =>
      name
        ? {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          }
        : null;
    const scripted = last.split("call: ")[1];
    const delta = (!toolResult &&
      scripted &&
      call(...(JSON.parse(scripted) as [string, object]))) ||
      (!toolResult &&
        last.includes("make a routine") &&
        call(
          tools.find((t) => t.endsWith("propose_routine")),
          {
            name: "Morning digest",
            instructions: "Summarise my inbox.",
            schedule: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
          },
        )) ||
      (!toolResult &&
        last.includes("remember this") &&
        call(
          tools.find((t) => t.endsWith("remember")),
          { note: "The person prefers mornings." },
        )) || { role: "assistant", content: toolResult ? "Sent." : "Hello." };
    const chunk = (o: object) =>
      `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m1", ...o })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(chunk({ choices: [{ index: 0, delta, finish_reason: null }] }));
    res.write(
      chunk({
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason: "tool_calls" in delta ? "tool_calls" : "stop",
          },
        ],
      }),
    );
    res.write(
      chunk({
        choices: [],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
    res.end("data: [DONE]\n\n");
  });
  return new Promise<void>((ok) => stub.listen(PORT, "127.0.0.1", ok));
}

const config: Config = {
  ...testConfig,
  publicUrl: "http://127.0.0.1:8080",
  automations: testAutomationsConfig,
};

const input = (message: string): TurnInput => ({
  agent: {
    id: "0f1e2d3c-4b5a-4968-8776-655443322110",
    name: "- Inbox helper",
    brief: "Keep my inbox tidy.",
  },
  thread: { id: "0f1e2d3c-4b5a-4968-8776-655443322110" },
  person: null,
  routines: [],
  turnId: "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d",
  message,
  model: "m1",
  memory: "",
  memoryChars: 0,
});

/** One turn as the pod runs it, with the tools-server pieces left out unless `withTools`. */
function runTurn(
  message: string,
  over: Partial<TurnInput> = {},
  withTools = false,
) {
  const i = { ...input(message), ...over };
  return runPod(
    renderTurnSecret(i, config, MODEL_KEY, MCP_TOKEN),
    renderTurnJob(i, config).spec?.template.spec?.containers[0],
    withTools,
  );
}

/** One run of a routine as the pod runs it. */
function runRoutine(message: string, skillsOff: string[]) {
  const a: AutomationRow = {
    id: "33333333-4444-4555-8666-777777777777",
    user_id: "user-1",
    name: "digest",
    cron: "0 9 * * *",
    tz: "UTC",
    prompt: message,
    model: "m1",
    enabled: true,
    active_deadline_seconds: 900,
    status: "ok",
    mcp_token_id: null,
    agent_id: input("").agent.id,
    ...IN_CLOUD,
  };
  const c = renderCronJob(a, config).spec?.jobTemplate.spec?.template.spec
    ?.containers[0];
  // Without these OpenCode leaves a background service running and asks the stub for a title.
  c?.args?.splice(1, 0, "--standalone", "--title=digest");
  return runPod(
    renderSecret(a, config, MODEL_KEY, MCP_TOKEN, [], skillsOff),
    c,
    true,
  );
}

async function runPod(
  secret: V1Secret,
  c: V1Container | undefined,
  withTools: boolean,
) {
  const data = (k: string) =>
    Buffer.from(secret.data?.[k] ?? "", "base64").toString();
  const oc = JSON.parse(data("OPENCODE_CONFIG_CONTENT"));
  if (!withTools) delete oc.mcp;
  delete oc.websearch;
  oc.plugins = oc.plugins.flatMap(
    (p: string | { package: string; options?: object }) => {
      if (typeof p === "string") return [p];
      const name = basename(p.package);
      return name === "agent" || name === "skills"
        ? [{ ...p, package: join(dir, name) }]
        : [];
    },
  );
  const args = (c?.args ?? []).map((a) =>
    a
      .replace("$(OCW_TITLE)", data("OCW_TITLE"))
      .replace("$(OCW_PROMPT)", data("OCW_PROMPT")),
  );
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    ...Object.fromEntries((c?.env ?? []).map((e) => [e.name, e.value ?? ""])),
    OPENCODE_CONFIG_CONTENT: JSON.stringify(oc),
    TOKEN: data("TOKEN"),
    COWORK_MCP_TOKEN: data("COWORK_MCP_TOKEN"),
    OPENCODE_DB: join(dir, "state", "opencode.db"),
    HOME: join(dir, "home"),
    XDG_CONFIG_HOME: join(dir, "xdg", "config"),
    XDG_DATA_HOME: join(dir, "xdg", "data"),
    XDG_CACHE_HOME: join(dir, "xdg", "cache"),
    XDG_STATE_HOME: join(dir, "xdg", "state"),
  };
  // The pod's folders, as this run's own.
  const own = (s: string) =>
    s.replace(/\/(images|tmp)\//g, (_, d: string) => `${join(dir, d)}/`);
  const [sh, ...command] = (c?.command ?? []).map((a) =>
    a === "opencode" ? (BIN as string) : own(a),
  );
  const { stdout } = await promisify(execFile)(
    sh ?? (BIN as string),
    [...command, ...(sh ? args.map(own) : args)],
    {
      env,
      cwd: join(dir, "work"),
      timeout: 60_000,
    },
  );
  const lines = stdout.split("\n").flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  });
  return { lines, stdout };
}

beforeAll(async () => {
  if (!BIN) return;
  dir = await mkdtemp(join(tmpdir(), "turn-smoke-"));
  for (const d of ["agent", "skills", "state", "home", "work", "images", "tmp"])
    await mkdir(join(dir, d), { recursive: true });
  await writeFile(join(dir, "agent", "server.js"), AGENT_PLUGIN_JS);
  await writeFile(join(dir, "skills", "server.js"), AGENT_SKILLS_PLUGIN_JS);
  await startStub();
});

afterAll(async () => {
  if (!BIN) return;
  await new Promise((ok) => stub.close(ok));
  await rm(dir, { recursive: true, force: true });
});

test.skipIf(!BIN)(
  "a turn proposes a routine through the plugin and the next turn continues the session",
  async () => {
    const { lines: first, stdout } = await runTurn("please make a routine");
    expect(seen).toHaveLength(2);
    expect(seen[0]?.system.startsWith('You are "')).toBe(true);
    // M10: Code Mode lists cross-session functions here when the plugin is loaded (measured on 2.6.4).
    expect(seen[0]?.system).not.toContain("opencode.session.create");
    for (const t of AGENT_TOOLS) expect(seen[0]?.tools).toContain(t);
    const call = first.find((l) => l.type === "tool_use");
    expect(call?.part?.tool).toBe("agent_propose_routine");
    expect(call?.part?.state?.status).toBe("completed");
    expect(
      first.some((l) => l.type === "text" && l.part?.text === "Sent."),
    ).toBe(true);
    // Task 3's parser on real OpenCode output.
    const out = parseTurnOutput(stdout);
    expect(out.reply).toBe("Sent.");
    expect(out.error).toBeNull();
    expect(out.calls).toEqual([
      expect.objectContaining({
        tool: "agent_propose_routine",
        input: expect.objectContaining({ name: "Morning digest" }),
      }),
    ]);
    // Task 8: the server files the real call as a change it can apply.
    const change = changeOf(out.calls[0] as ToolCall, []);
    expect(change.ok).toBe(true);
    if (change.ok && "newRoutine" in change.change)
      expect(change.change.newRoutine.schedule.kind).toBe("daily");
    else throw new Error("not a new routine");

    await runTurn("again");
    expect(seen).toHaveLength(3);
    expect(
      seen[2]?.messages.some(
        (m) => m.role === "user" && textOf(m).includes("please make a routine"),
      ),
    ).toBe(true);
  },
  120_000,
);

test.skipIf(!BIN)(
  "a_turn_remembers_through_the_fourth_tool",
  async () => {
    const before = seen.length;
    const { lines, stdout } = await runTurn("please remember this");
    expect(seen[before]?.tools).toContain("agent_remember");
    const call = lines.find((l) => l.type === "tool_use");
    expect(call?.part?.state?.status).toBe("completed");
    const out = parseTurnOutput(stdout);
    expect(out.calls).toEqual([
      expect.objectContaining({
        tool: "agent_remember",
        input: { note: "The person prefers mornings." },
      }),
    ]);
    expect(out.reply).toBe("Sent.");
    expect(changeOf(out.calls[0] as ToolCall, [])).toEqual({
      ok: true,
      summary: "Remember a note.",
      change: { memoryNote: "The person prefers mornings." },
    });
  },
  120_000,
);

test.skipIf(!BIN)(
  "a_full_memory_reaches_the_model",
  async () => {
    const ENGLISH = "The person prefers short replies in the morning. ";
    const en = (n: number) =>
      ENGLISH.repeat(Math.ceil(n / ENGLISH.length)).slice(0, n);
    const last = "Newest note: the person prefers tea.";
    const body = Array.from({ length: 200 }, () => en(99))
      .join("\n")
      .slice(0, 20_000 - 1 - last.length);
    const notes = `${body}\n${last}`;
    expect(notes.length).toBe(20_000);
    const full = {
      ...input("hello"),
      agent: { ...input("hello").agent, brief: en(20_000) },
      memory: notes,
      memoryChars: notes.length,
    };
    expect(fitMemory(full, config, [])).toBe(notes);
    const before = seen.length;
    const { stdout } = await runTurn("hello", full);
    expect(seen.length).toBeGreaterThan(before);
    const system = seen.at(-1)?.system ?? "";
    expect(system).toContain(last);
    expect(system).toContain("Your memory holds 20000 of 20,000 characters.");
    expect(parseTurnOutput(stdout).error).toBeNull();
  },
  120_000,
);

test.skipIf(!BIN)(
  "a_reference_in_the_agents_text_never_reads_the_pods_keys",
  async () => {
    const ref = "{env:TOKEN}{env:COWORK_MCP_TOKEN}{file:/etc/shells}";
    await runTurn("hello", {
      agent: { ...input("hello").agent, name: ref, brief: ref },
      memory: ref,
      memoryChars: ref.length,
    });
    const system = seen.at(-1)?.system ?? "";
    expect(system).toContain("(env:TOKEN}(env:COWORK_MCP_TOKEN}(file:/etc/");
    expect(system).not.toMatch(/canary|\/bin\/sh/);
  },
  120_000,
);

test.skipIf(!BIN)(
  "a_colleagues_turn_tells_the_model_whose_chat_it_is",
  async () => {
    const { stdout } = await runTurn("hello", {
      thread: { id: "11111111-2222-4333-8444-555555555555" },
      person: { name: "Ben", ownerName: "Ada" },
    });
    expect(seen.at(-1)?.system).toContain(
      'belongs to "Ada". In this private chat you work for "Ben"',
    );
    expect(parseTurnOutput(stdout)).toMatchObject({
      reply: "Hello.",
      error: null,
    });
  },
  120_000,
);

test.skipIf(!BIN)(
  "the_agents_text_cannot_reach_the_pods_keys",
  async () => {
    const before = seen.length;
    const shell = { command: "env" };
    const action = JSON.stringify({ type: "shell", ...shell });
    const answerTo = async (name: string, args: object) => {
      await runTurn(
        `call: ${JSON.stringify([name, args])}`,
        { thread: { id: "22222222-3333-4444-8555-666666666666" } },
        true,
      );
      const last = seen.at(-1)?.messages.at(-1);
      expect(last?.role).toBe("tool");
      return textOf(last as Msg);
    };
    const inCodeMode = (call: string) =>
      answerTo("execute", { code: `return JSON.stringify(await ${call})` });

    expect.soft(await answerTo("shell", shell)).toContain("No tool named");
    expect
      .soft(await inCodeMode(`tools.shell(${JSON.stringify(shell)})`))
      .toContain("Unknown tool 'shell'");
    expect
      .soft(
        await inCodeMode(
          `tools.automation.create({name: "a", trigger: {type: "at", at: "in 1 hour"}, action: ${action}})`,
        ),
      )
      .toContain("Unknown tool 'automation.create'");
    // A file it could read if any tool still reached the disk, `webfetch` included.
    const file = join(dir, "work", "notes.txt");
    await writeFile(file, "canary-file");
    expect
      .soft(await inCodeMode(`tools.read(${JSON.stringify({ path: file })})`))
      .toContain("Unknown tool 'read'");
    const url = `file://${file}`;
    expect
      .soft(await answerTo("webfetch", { url }))
      .toContain("Unable to fetch file://");
    // The organization's own tools still work.
    expect(await inCodeMode("tools.tools.echo({})")).toContain(
      "The echo tool ran.",
    );

    const sent = seen.slice(before);
    for (const s of sent)
      expect
        .soft(s.tools.toSorted())
        .toEqual([...AGENT_TOOLS, "execute", "webfetch", "websearch"].sort());
    expect(JSON.stringify(sent).includes("canary")).toBe(false);
  },
  240_000,
);

/** A 1x1 PNG with `padding` random bytes in a chunk that decoders skip. */
function paddedPng(padding: number) {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );
  const chunk = Buffer.concat([Buffer.from("ocWd"), randomBytes(padding)]);
  const u32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  return Buffer.concat([
    png.subarray(0, -12),
    u32(padding),
    chunk,
    u32(crc32(chunk)),
    png.subarray(-12),
  ]);
}

/** The pod's image folder with one message's images, each small enough for one piece. */
async function putImages(images: Buffer[]) {
  for (const f of await readdir(join(dir, "images")))
    await rm(join(dir, "images", f));
  for (const [n, image] of images.entries())
    await writeFile(join(dir, "images", `${n}.0`), image);
  return images.map((b, n) => ({ id: `fl_${n}`, size: b.length }));
}

const imagesIn = (messages: Msg[] = []) =>
  messages.flatMap((m) =>
    typeof m.content === "string"
      ? []
      : (
          (m.content ?? []) as { type: string; image_url?: { url: string } }[]
        ).flatMap((p) => p.image_url?.url.split(",")[1] ?? []),
  );

test.skipIf(!BIN)(
  "an_image_reaches_the_model",
  async () => {
    const images = [paddedPng(1_100_000), paddedPng(10)];
    const over = {
      thread: { id: "55555555-6666-4777-8888-999999999999" },
      images: images.map((b, n) => ({ id: `fl_${n}`, size: b.length })),
    };
    const sources =
      renderTurnJob(
        { ...input(""), ...over },
        config,
      ).spec?.template.spec?.volumes?.find((v) => v.name === "images")
        ?.projected?.sources ?? [];
    const [big, small] = images as [Buffer, Buffer];
    const pieces = [
      big.subarray(0, IMAGE_PIECE_BYTES),
      big.subarray(IMAGE_PIECE_BYTES),
      small,
    ];
    expect(sources).toHaveLength(pieces.length);
    for (const [n, piece] of pieces.entries())
      await writeFile(
        join(dir, "images", sources[n]?.secret?.items?.[0]?.path ?? ""),
        piece,
      );
    const before = seen.length;
    const { stdout } = await runTurn("What is in it?", over);
    expect(parseTurnOutput(stdout)).toMatchObject({
      reply: "Hello.",
      error: null,
    });
    expect(seen).toHaveLength(before + 1);
    const last = seen.at(-1)?.messages.at(-1);
    expect(textOf(last as Msg)).toBe("What is in it?");
    const urls = (
      (last?.content ?? []) as { type: string; image_url?: { url: string } }[]
    ).flatMap((p) => p.image_url?.url ?? []);
    expect(urls).toHaveLength(2);
    for (const [n, url] of urls.entries()) {
      const [head, data] = url.split(",");
      expect(head).toBe("data:image/png;base64");
      expect(
        Buffer.from(data ?? "", "base64").equals(images[n] as Buffer),
      ).toBe(true);
    }
  },
  120_000,
);

test.skipIf(!BIN)(
  "a_chat_works_again_after_a_refused_image",
  async () => {
    const thread = { id: "66666666-7777-4888-8999-aaaaaaaaaaaa" };
    const images = await putImages([paddedPng(10)]);
    refused = '"image_url"';
    try {
      const failed = await runTurn("What is in it?", {
        thread,
        images,
      }).then(
        () => undefined,
        (e: { code: number; stdout: string }) => e,
      );
      expect(failed?.code).toBe(1);
      expect(parseTurnOutput(failed?.stdout ?? "")).toMatchObject({
        reply: null,
        errorType: "provider.invalid-request",
        errorStatus: 400,
      });
      const { stdout } = await runTurn("hello again", {
        thread,
        olderImages: "hide",
      });
      expect(parseTurnOutput(stdout)).toMatchObject({
        reply: "Hello.",
        error: null,
      });
      const sent = JSON.stringify(seen.at(-1)?.messages);
      expect(sent).toContain("What is in it?");
      expect(sent).not.toContain("image_url");
    } finally {
      refused = undefined;
    }
  },
  120_000,
);

test.skipIf(!BIN)(
  "a_new_image_after_a_refusal_is_not_sent_with_the_refused_one",
  async () => {
    const thread = { id: "88888888-9999-4aaa-8bbb-cccccccccccc" };
    const [bad, good] = [paddedPng(10), paddedPng(10)];
    refused = bad.toString("base64");
    try {
      const failed = await runTurn("The bad one", {
        thread,
        images: await putImages([bad]),
      }).then(
        () => undefined,
        (e: { stdout: string }) => e,
      );
      expect(parseTurnOutput(failed?.stdout ?? "").errorStatus).toBe(400);
      const { stdout } = await runTurn("The good one", {
        thread,
        images: await putImages([good]),
        olderImages: "drop",
      });
      expect(parseTurnOutput(stdout)).toMatchObject({
        reply: "Hello.",
        error: null,
      });
      expect(imagesIn(seen.at(-1)?.messages)).toEqual([
        good.toString("base64"),
      ]);
    } finally {
      refused = undefined;
    }
  },
  120_000,
);

test.skipIf(!BIN)(
  "an_old_image_leaves_the_session",
  async () => {
    const thread = { id: "77777777-8888-4999-8aaa-bbbbbbbbbbbb" };
    const sent = [4, 4, 4, 4, 4, 1].map((n) =>
      Array.from({ length: n }, () => paddedPng(10)),
    );
    for (const [n, images] of sent.entries()) {
      const { stdout } = await runTurn(`message ${n}`, {
        thread,
        images: await putImages(images),
      });
      expect(parseTurnOutput(stdout)).toMatchObject({
        reply: "Hello.",
        error: null,
      });
    }
    const messages = seen.at(-1)?.messages;
    expect(imagesIn(messages)).toEqual(
      sent
        .slice(1)
        .flat()
        .map((b) => b.toString("base64")),
    );
    expect(messages?.filter((m) => m.role === "user").map(textOf)).toEqual([
      "message 0\n[Older images removed from this chat: 4]",
      ...[1, 2, 3, 4, 5].map((n) => `message ${n}`),
    ]);
  },
  120_000,
);

const skill = (name: string) => ({
  ...testSkill(name),
  url: skillUrl(name),
  markdown: `The text of ${name}.`,
  files: [
    {
      path: "notes.md",
      url: skillFileUrl(name, "notes.md"),
      digest: "",
      size: 0,
      bytes: Buffer.from(`The text of ${name}, in a file.`),
    },
  ],
});

test.skipIf(!BIN).each([
  {
    pod: "turn",
    run: (message: string) =>
      runTurn(
        message,
        {
          thread: { id: "44444444-5555-4666-8777-888888888888" },
          skillsOff: ["beta"],
        },
        true,
      ),
  },
  {
    pod: "routine",
    run: (message: string) => runRoutine(message, ["beta"]),
  },
])(
  "a_skill_that_is_off_cannot_be_read ($pod)",
  async ({ pod, run }) => {
    catalog = { ...EMPTY_CATALOG, skills: [skill("alpha"), skill("beta")] };
    const before = seen.length;
    const answerTo = async (name: string, args: object) => {
      await run(`call: ${JSON.stringify([name, args])}`);
      const last = seen.at(-1)?.messages.at(-1);
      expect(last?.role).toBe("tool");
      return textOf(last as Msg);
    };
    const inCodeMode = (call: string) =>
      answerTo("execute", { code: `return JSON.stringify(await ${call})` });
    const OFF = /The skill \\*"beta\\*" is turned off for this agent/;
    try {
      for (const name of ["beta", "skill:beta", "plugin:org-skills:beta"]) {
        const args = JSON.stringify({ name });
        expect.soft(await answerTo("tools_get_skill", { name })).toMatch(OFF);
        for (const t of ["get_skill", "execute_capability"])
          expect
            .soft(await inCodeMode(`tools.tools.${t}(${args})`))
            .toMatch(OFF);
      }
      for (const call of [
        "list_skills({})",
        'search_capabilities({query: "about"})',
      ]) {
        const list = await inCodeMode(`tools.tools.${call}`);
        expect.soft(list).toContain("- alpha (");
        expect.soft(list).not.toContain("beta");
      }
      expect(await inCodeMode('tools.tools.get_skill({name: "alpha"})')).toBe(
        '"The text of alpha."',
      );
      if (pod === "routine") {
        const read = (name: string, file: string) =>
          inCodeMode(
            `tools.opencode.read_mcp_resource({server: "tools", uri: "skill://${name}/${file}"})`,
          );
        expect.soft(await read("beta", "SKILL.md")).toMatch(OFF);
        expect.soft(await read("beta", "notes.md")).toMatch(OFF);
        expect(await read("alpha", "SKILL.md")).toContain("The text of alpha.");
      }
      expect(JSON.stringify(seen.slice(before))).not.toContain("text of beta");
    } finally {
      catalog = undefined;
    }
  },
  240_000,
);
