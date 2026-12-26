// ToolHive policy and route smoke test (P4 Task 14). Run after README.md's set-up:
//   node --experimental-strip-types apps/server/test/toolhive-smoke/run.ts
// VMCP_IMAGE must be set exactly when setup.sh had it: it selects the checks for the patched vMCP.
// Prints one `ITEM=<name> PASS|FAIL <detail>` line per assertion; exits 1 if any fails.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { KubeConfig } from "@kubernetes/client-node";
import { CEDAR_ACTIONS } from "../../dist/mcp/cedar/actions.js";
import { compilePolicy, type Grant } from "../../dist/mcp/cedar/compile.js";
import {
  callHints,
  evaluateTool,
  principalFromIntrospection,
} from "../../dist/mcp/cedar/evaluate.js";
import { k8sPolicyCluster } from "../../dist/mcp/policy/k8s.js";
import {
  replayAgentIndexRead,
  replayDesktopProbe,
  replaySkillCatalogRead,
  replayStrictProbe,
} from "./probe-replay.ts";

const NS = "smoke";
const HOST = "cowork.example.com";
const PORT = Number(process.env.SMOKE_PORT ?? 18080);
const VERSION = process.env.TOOLHIVE_VERSION ?? "0.80.0";
const AGENT = "/mcp/agent";
const TOOLS = "/mcp/agent/connections/tools";
const PATCHED = (process.env.VMCP_IMAGE ?? "") !== "";
console.log(PATCHED ? "MODE patched" : "MODE stock");
// What the desktop's app host sends (MIT apps/server/src/mcp-app-host.ts clientOptions).
const APPS_CLIENT = {
  extensions: {
    "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
  },
};

const results: { name: string; ok: boolean; detail: string }[] = [];
function item(name: string, ok: boolean, detail = ""): void {
  results.push({ name, ok, detail });
  console.log(`ITEM=${name} ${ok ? "PASS" : "FAIL"} ${detail}`);
}
async function check(
  name: string,
  fn: () => Promise<string | true>,
): Promise<void> {
  try {
    const r = await fn();
    item(name, r === true, r === true ? "" : r);
  } catch (e) {
    item(name, false, e instanceof Error ? e.message : String(e));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const kubectl = (...args: string[]) =>
  execFileSync("kubectl", ["-n", NS, ...args], { encoding: "utf8" });
const kjson = (...args: string[]) => JSON.parse(kubectl(...args, "-o", "json"));

// --- HTTP through the port-forwarded gateway, with the Host header the route matches ---

type Reply = { status: number; headers: Record<string, string>; text: string };

function http(
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: PORT,
        method,
        path,
        headers: { host: HOST, ...headers },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          text += c;
          // A GET event stream stays open; its status and headers are enough.
          if (method === "GET") res.destroy();
        });
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers as Record<string, string>,
            text,
          }),
        );
        res.on("close", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers as Record<string, string>,
            text,
          }),
        );
      },
    );
    req.setTimeout(30_000, () =>
      req.destroy(new Error(`timeout ${method} ${path}`)),
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** A fetch on top of `http`, for the probe replay. */
const gatewayFetch = (async (url: string | URL, init?: RequestInit) => {
  const u = new URL(String(url));
  const r = await http(
    init?.method ?? "GET",
    u.pathname + u.search,
    init?.headers as Record<string, string>,
    init?.body as string,
  );
  return new Response(r.text === "" ? null : r.text, {
    status: r.status === 0 ? 599 : r.status,
    headers: r.headers,
  });
}) as typeof fetch;

function parse(r: Reply): Record<string, unknown> | null {
  const raw = r.text;
  if (raw.trim() === "") return null;
  const data = /^data:/m.test(raw)
    ? raw
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .find((d) => d.includes('"id"'))
    : raw;
  return data === undefined ? null : JSON.parse(data);
}

type ListedTool = { name: string; _meta?: unknown };
const modelOnly = (tool: ListedTool | undefined) =>
  isDeepStrictEqual(
    (tool?._meta as { ui?: { visibility?: unknown } } | undefined)?.ui
      ?.visibility,
    ["model"],
  );

class Session {
  id: string | null = null;
  next = 1;
  readonly path: string;
  readonly token: string | null;
  // No parameter properties: node's strip-only TypeScript refuses them.
  constructor(path: string, token: string | null) {
    this.path = path;
    this.token = token;
  }
  headers(): Record<string, string> {
    return {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...(this.token === null ? {} : { authorization: `Bearer ${this.token}` }),
      ...(this.id === null ? {} : { "mcp-session-id": this.id }),
    };
  }
  async call(
    method: string,
    params: unknown = {},
  ): Promise<{ r: Reply; body: Record<string, unknown> | null }> {
    const r = await http(
      "POST",
      this.path,
      this.headers(),
      JSON.stringify({ jsonrpc: "2.0", id: this.next++, method, params }),
    );
    return { r, body: r.status === 200 ? parse(r) : null };
  }
  async init(
    version = "2025-06-18",
    capabilities: object = {},
  ): Promise<{ r: Reply; body: Record<string, unknown> | null }> {
    const out = await this.call("initialize", {
      protocolVersion: version,
      capabilities,
      clientInfo: { name: "smoke", version: "1" },
    });
    this.id = out.r.headers["mcp-session-id"] ?? null;
    if (out.r.status === 200) {
      await http(
        "POST",
        this.path,
        this.headers(),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      );
    }
    return out;
  }
  async tools(): Promise<ListedTool[]> {
    const { body } = await this.call("tools/list");
    return (body?.result as { tools?: ListedTool[] } | undefined)?.tools ?? [];
  }
  async toolNames(): Promise<string[]> {
    return (await this.tools()).map((t) => t.name);
  }
}

async function opened(
  path: string,
  token: string,
  capabilities?: object,
): Promise<Session> {
  const s = new Session(path, token);
  const { r } = await s.init(undefined, capabilities);
  if (r.status !== 200)
    throw new Error(`initialize ${r.status} ${r.text.slice(0, 200)}`);
  return s;
}

// --- Policy ---

const g = (o: Partial<Grant>): Grant => ({
  id: "g",
  subjectType: "group",
  subject: "smoke-allow",
  backend: "yardstick",
  tool: null,
  effect: "permit",
  actions: ["call", "read"],
  conditions: {},
  ...o,
});
// The visible backends, so compilePolicy emits an agent-block-backend forbid for each.
const BACKENDS = ["resource-stub", "yardstick"];
const FIXTURE: Grant[] = [
  g({ id: "a-allow" }),
  // Lists `resource-stub_show_app` for t-allow, so S6 tests `_meta` and not the grant; `call` is for the block checks.
  g({ id: "c-stub", backend: "resource-stub", actions: ["call", "read"] }),
  g({
    id: "b-auto",
    effect: "forbid",
    subjectType: "all",
    subject: null,
    actions: ["call"],
    conditions: { clientKind: "automation", readOnlyOnly: true },
  }),
];

const kc = new KubeConfig();
kc.loadFromDefault();
const cluster = k8sPolicyCluster(kc, {
  introspection: { clientId: "vmcp-tools", clientSecret: "smoke-secret" },
  namespace: NS,
  policyName: "mcp-policy",
  vmcpName: "tools",
  internalPort: 8081,
});

async function applyAndWait(policies: string[]): Promise<string | true> {
  const { generation } = await cluster.apply({ policies });
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const s = await cluster.readStatus();
    if (s.observedGeneration >= generation && s.valid === false)
      return `Valid=False: ${s.message ?? ""}`;
    if (
      s.observedGeneration >= generation &&
      s.valid === true &&
      s.configHash !== null &&
      s.vmcpAuthzConfigHash === s.configHash &&
      s.rolloutComplete
    ) {
      // The Service may still point at the old pod for a moment.
      await sleep(3_000);
      return true;
    }
    await sleep(1_000);
  }
  return "no completed rollout within 180 s";
}

/** `ok` may answer what it saw instead of false; a timeout names that, or the last error. */
async function waitFor(
  what: string,
  ok: () => Promise<boolean | string>,
  ms = 180_000,
): Promise<void> {
  const deadline = Date.now() + ms;
  let seen: boolean | string = false;
  while (Date.now() < deadline) {
    seen = await ok().catch((e: unknown) =>
      e instanceof Error ? e.message : String(e),
    );
    if (seen === true) return;
    await sleep(2_000);
  }
  throw new Error(`timed out waiting for ${what}${seen ? `: ${seen}` : ""}`);
}

function backendStatus(name: string): string {
  const vmcp = kjson("get", "virtualmcpserver", "tools");
  const backends: { name?: string; status?: string; health?: string }[] =
    vmcp.status?.discoveredBackends ?? vmcp.status?.backends ?? [];
  const backend = backends.find((b) => b.name === name);
  return backend === undefined
    ? "missing"
    : `${backend.status ?? ""}${backend.health ?? ""}`;
}
function backendHealthy(name: string): boolean {
  const status = backendStatus(name);
  return /healthy|ready|running/i.test(status) && !/unhealthy/i.test(status);
}
const waitForHelper = (wanted: "ready" | "unavailable") =>
  waitFor(`0-openwork-helper to be ${wanted}`, async () => {
    const status = backendStatus("0-openwork-helper");
    return status === wanted || status;
  });

// Adds backends while the test runs, each as "<entry>:<service>".
const applyEntries = (...pairs: string[]) =>
  execFileSync("kubectl", ["-n", NS, "apply", "-f", "-"], {
    input: pairs
      .map((pair) => {
        const [name, svc] = pair.split(":");
        return `apiVersion: toolhive.stacklok.dev/v1beta1
kind: MCPServerEntry
metadata: { name: ${name}, namespace: ${NS} }
spec:
  groupRef: { name: tools }
  transport: streamable-http
  remoteUrl: http://${svc}.${NS}.svc.cluster.local:8082/mcp
  allowPrivateEndpoint: true
`;
      })
      .join("---\n"),
  });
// skill_shadow's entries. "0-decoy" < "0-openwork-helper" by byte order (versions.ts sortsBeforeHelper), so it owns
// both indexes; zz-template sorts last and advertises skill://{name}/SKILL.md, which matches any skill no backend lists
// and sorts before the helper's skill://{name}/{+path}.
const SHADOW_ENTRIES = ["0-decoy:decoy-stub", "zz-template:template-stub"];
const dropAddedEntries = () =>
  kubectl(
    "delete",
    "mcpserverentry",
    "0-decoy",
    "zz-template",
    "apps-stub",
    "0-apps-decoy",
    "--ignore-not-found",
  );

// --- Run ---

// A killed run leaves its entries, and skill_shadow's shadow both indexes for every check.
dropAddedEntries();

const svc = execFileSync(
  "kubectl",
  [
    "get",
    "svc",
    "-n",
    "envoy-gateway-system",
    "-l",
    `gateway.envoyproxy.io/owning-gateway-name=smoke-gw,gateway.envoyproxy.io/owning-gateway-namespace=${NS}`,
    "-o",
    "jsonpath={.items[0].metadata.name}",
  ],
  { encoding: "utf8" },
).trim();
const forward = spawn(
  "kubectl",
  ["port-forward", "-n", "envoy-gateway-system", `svc/${svc}`, `${PORT}:80`],
  { stdio: "ignore" },
);
await sleep(3_000);

try {
  await check("env_reaches_pod", async () => {
    const deploy = kjson("get", "deploy", "tools");
    const vmcp = deploy.spec.template.spec.containers.find(
      (c: { name: string }) => c.name === "vmcp",
    );
    const env = (vmcp?.env ?? []).find(
      (e: { name: string }) => e.name === "INSECURE_DISABLE_URL_VALIDATION",
    );
    const oidc = kjson("get", "mcpoidcconfig", "open-cowork");
    const valid = (oidc.status?.conditions ?? []).find(
      (c: { type: string }) => c.type === "Valid",
    );
    if (env?.value !== "true") return `env ${JSON.stringify(env)}`;
    if (valid?.status !== "True") return `MCPOIDCConfig Valid=${valid?.status}`;
    return true;
  });

  await check("apply_waits_for_rollout", () =>
    applyAndWait(compilePolicy(FIXTURE, BACKENDS).policies),
  );

  await check("agent_endpoint", async () => {
    for (const v of ["2025-06-18", "2025-03-26"]) {
      const s = new Session(AGENT, "t-allow");
      const { r, body } = await s.init(v);
      const got = (body?.result as { protocolVersion?: string } | undefined)
        ?.protocolVersion;
      if (r.status !== 200 || got !== v)
        return `initialize ${v}: ${r.status} ${got}`;
    }
    const s = new Session(AGENT, "t-allow");
    await s
      .call("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "smoke", version: "1" },
      })
      .then(({ r }) => {
        s.id = r.headers["mcp-session-id"] ?? null;
      });
    const note = await http(
      "POST",
      AGENT,
      s.headers(),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    );
    if (note.status !== 202 || note.text !== "")
      return `notification ${note.status} ${JSON.stringify(note.text)}`;
    const names = await s.toolNames();
    const yard = names.filter((n) => n.startsWith("yardstick_"));
    if (
      yard.length === 0 ||
      !names.includes("search_capabilities") ||
      !names.includes("execute_capability")
    )
      return `tools ${names.join(",")}`;
    const call = await s.call("tools/call", {
      name: yard[0],
      arguments: { input: "smoke" },
    });
    if (call.r.status !== 200 || call.body?.result === undefined)
      return `tools/call ${call.r.status} ${call.r.text.slice(0, 200)}`;
    // Measured on 0.77.0: HTTP 403, JSON-RPC error 403 "read denied by authorization policy". The plugin treats any
    // non-2xx index read as failed and falls back to its last list or [] (MIT packages/opencode-plugin mcp.ts:171).
    const read = await s.call("resources/read", {
      uri: "openwork://connect/mcp-servers/index.json",
    });
    const contents = (
      parse(read.r)?.result as { contents?: unknown } | undefined
    )?.contents;
    if (read.r.status === 200 && contents !== undefined)
      return `resources/read served an index: ${read.r.text.slice(0, 200)}`;
    console.log(
      `  resources/read shape: ${read.r.status} ${read.r.text.slice(0, 160)}`,
    );
    const sse = await http("GET", AGENT, {
      ...s.headers(),
      accept: "text/event-stream",
    });
    if (
      sse.status !== 200 ||
      !String(sse.headers["content-type"]).includes("text/event-stream")
    )
      return `GET ${sse.status} ${sse.headers["content-type"]}`;
    const cm = await http(
      "POST",
      `${AGENT}?codemode=false`,
      s.headers(),
      JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list" }),
    );
    if (cm.status !== 200) return `codemode=false ${cm.status}`;
    const del = await http("DELETE", AGENT, s.headers());
    if (del.status !== 200) return `DELETE ${del.status}`;
    return true;
  });

  await check("server_instructions", async () => {
    const { r, body } = await new Session(AGENT, "t-allow").init();
    const text = (body?.result as { instructions?: string } | undefined)
      ?.instructions;
    if (r.status !== 200) return `initialize ${r.status}`;
    if (!text?.includes("get_skill") || !text.includes("search_capabilities"))
      return `instructions ${JSON.stringify(text)}`;
    return true;
  });

  await check("connections_tools_path", async () => {
    const s = await opened(TOOLS, "t-allow");
    const names = await s.toolNames();
    return names.some((n) => n.startsWith("yardstick_")) &&
      names.includes("search_capabilities")
      ? true
      : `tools ${names.join(",")}`;
  });

  await check("route_fallthrough", async () => {
    for (const p of [
      "/mcp/agent/",
      "/mcp/agentx",
      "/mcp/agent/connections/toolsX",
    ]) {
      const r = await http(
        "POST",
        p,
        { "content-type": "application/json" },
        "{}",
      );
      if (r.headers["x-smoke-echo"] !== "1")
        return `${p} ${r.status} reached vMCP`;
    }
    return true;
  });

  await check("operator_renders_composites", async () => {
    const maps = kubectl("get", "configmap", "-o", "yaml");
    for (const needle of [
      "search_capabilities",
      "execute_capability",
      "excludeAll",
      "0-openwork-helper",
    ]) {
      if (!maps.includes(needle)) return `rendered config lacks ${needle}`;
    }
    // The policy apply above restarted vMCP, which publishes backend health at start and then only every 30 s.
    await waitForHelper("ready");
    return true;
  });

  await check("desktop_probe_names", async () => {
    const names = await (await opened(AGENT, "t-allow")).toolNames();
    return names.includes("search_capabilities") &&
      names.includes("execute_capability") &&
      names.some((n) => n.startsWith("yardstick_"))
      ? true
      : `tools ${names.join(",")}`;
  });

  await check("desktop_probe_replay", async () => {
    for (const t of ["t-allow", "t-deny", "t-auto"]) {
      const r = await replayDesktopProbe(
        `http://${HOST}${AGENT}`,
        t,
        gatewayFetch,
      );
      if (!r.ok) return `${t}: ${r.failure} ${r.names.join(",")}`;
    }
    return true;
  });

  await check("strict_probe_replay", async () => {
    const r = await replayStrictProbe(
      `http://${HOST}${AGENT}`,
      "t-allow",
      gatewayFetch,
    );
    console.log(`  strict probe: tools=${r.toolCount} bytes=${r.bytes}`);
    return r.ok ? true : `${r.failure} tools=${r.toolCount} bytes=${r.bytes}`;
  });

  await check("composite_call", async () => {
    const s = await opened(AGENT, "t-allow");
    const ex = await s.call("tools/call", {
      name: "execute_capability",
      arguments: { name: "yardstick:x", arguments: {} },
    });
    const exText = JSON.stringify(ex.body);
    console.log(`  execute_capability shape: ${exText.slice(0, 400)}`);
    if (ex.r.status !== 200 || !exText.includes("yardstick_x"))
      return `execute_capability ${ex.r.status} ${exText.slice(0, 200)}`;
    const se = await s.call("tools/call", {
      name: "search_capabilities",
      arguments: { query: "slack" },
    });
    return se.r.status === 200 &&
      JSON.stringify(se.body).includes("already listed")
      ? true
      : `search_capabilities ${se.r.status} ${se.r.text.slice(0, 200)}`;
  });

  await check("skill_composites", async () => {
    const s = await opened(AGENT, "t-allow");
    // vMCP wraps a composite's text as JSON ({"text": ...}, spike S8), so the needle is matched in the unwrapped text.
    const composite = async (name: string, args: unknown) => {
      const { r, body } = await s.call("tools/call", { name, arguments: args });
      const result = body?.result as
        | { content?: { text?: string }[]; isError?: boolean }
        | undefined;
      const raw = (result?.content ?? []).map((c) => c.text ?? "").join("\n");
      let text = raw;
      try {
        const inner = JSON.parse(raw) as { text?: unknown };
        if (typeof inner?.text === "string") text = inner.text;
      } catch {}
      console.log(`  ${name}: ${r.status} ${raw.slice(0, 200)}`);
      return { ok: r.status === 200 && result?.isError !== true, text };
    };
    for (const [name, args, needle] of [
      [
        "get_skill",
        { name: "plugin:org-skills:smoke-skill" },
        "SMOKE-SKILL-BODY",
      ],
      [
        "execute_capability",
        { name: "skill:smoke-skill", arguments: {} },
        "SMOKE-SKILL-BODY",
      ],
      ["list_skills", {}, "- smoke-skill (plugin:org-skills:smoke-skill)"],
    ] as const) {
      const got = await composite(name, args);
      if (!got.ok || !got.text.includes(needle))
        return `${name}: ok=${got.ok} ${got.text.slice(0, 200)}`;
    }
    return true;
  });

  // --- The resources spike (Phase B Task 2). FIXTURE is live here; S3 adds a stub:// permit, S1/S4/S5 run under it.
  // The compiled policy itself permits skill://* since Task 5, so the spike's own reads use the stub's stub:// URI. ---

  const readUri = async (s: Session, uri: string, meta?: unknown) => {
    const { r } = await s.call("resources/read", {
      uri,
      ...(meta === undefined ? {} : { _meta: meta }),
    });
    const body = r.text.trim() === "" ? null : parse(r);
    const result = body?.result as
      | {
          contents?: { uri: string; text: string; _meta?: unknown }[];
          _meta?: unknown;
        }
      | undefined;
    console.log(`  resources/read ${uri}: ${r.status} ${r.text.slice(0, 300)}`);
    return { status: r.status, result };
  };

  const recordResourceLists = async (policy: string) => {
    for (const t of ["t-allow", "t-deny"]) {
      const { r } = await (await opened(AGENT, t)).call("resources/list");
      console.log(
        `RECORD resources_list_shape ${policy} ${t}: ${r.status} ${r.text.slice(0, 800)}`,
      );
    }
  };

  await check("resource_read_default_denied", async () => {
    const got = await readUri(
      await opened(AGENT, "t-allow"),
      "stub://probe.txt",
    );
    return got.result?.contents === undefined
      ? true
      : `served under FIXTURE: ${JSON.stringify(got.result)}`;
  });

  if (PATCHED) {
    await check("tool_meta_kept", async () => {
      const tools = await (await opened(AGENT, "t-allow")).tools();
      const show = tools.find((t) => t.name === "resource-stub_show_app");
      return isDeepStrictEqual(show?._meta, {
        ui: { resourceUri: "ui://stub/app.html" },
        "open-cowork/tool": { backend: "resource-stub", name: "show_app" },
      })
        ? true
        : `resource-stub_show_app: ${JSON.stringify(show)}`;
    });

    await check("plain_tool_model_only", async () => {
      const tools = await (await opened(AGENT, "t-allow")).tools();
      const bad = [
        "resource-stub_show_note",
        "execute_capability",
        "search_capabilities",
      ].filter((name) => !modelOnly(tools.find((t) => t.name === name)));
      return bad.length === 0
        ? true
        : `not model-only: ${JSON.stringify(tools.filter((t) => bad.includes(t.name)))}`;
    });
  } else {
    // S6. Asserts what 0.79.1 and 0.80.0 do: vMCP lists the tool but drops its `_meta`. See docs/superpowers/results/phase-b/vmcp-spike.md.
    await check("tool_meta_dropped", async () => {
      const { body } = await (await opened(AGENT, "t-allow")).call(
        "tools/list",
      );
      const tools =
        (body?.result as { tools?: { name: string; _meta?: unknown }[] })
          ?.tools ?? [];
      const show = tools.find((t) => t.name === "resource-stub_show_app");
      console.log(`  resource-stub_show_app: ${JSON.stringify(show)}`);
      if (show === undefined)
        return `not listed: ${tools.map((t) => t.name).join(",")}`;
      return show._meta === undefined
        ? true
        : `_meta now passes through: ${JSON.stringify(show._meta)}`;
    });
  }

  // Record only.
  {
    const s = await opened(AGENT, "t-allow");
    const ex = await s.call("tools/call", {
      name: "execute_capability",
      arguments: { name: "yardstick:x", arguments: {} },
    });
    const res = ex.body?.result as
      | { content?: unknown; structuredContent?: unknown }
      | undefined;
    console.log(
      `RECORD composite_text_shape content=${JSON.stringify(res?.content)}`,
    );
    console.log(
      `RECORD composite_text_shape structuredContent=${JSON.stringify(res?.structuredContent)}`,
    );
    const se = await s.call("tools/call", {
      name: "search_capabilities",
      arguments: { query: "x" },
    });
    console.log(
      `RECORD composite_text_shape search content=${JSON.stringify((se.body?.result as { content?: unknown } | undefined)?.content)}`,
    );
    await recordResourceLists("FIXTURE");
  }

  const STUB_PERMIT =
    '@id("spike-stub-read") permit(principal, action == Action::"read_resource", resource) when { resource has uri && resource.uri like "stub://*" };';
  await check("resource_permit_by_uri_pattern", async () => {
    const applied = await applyAndWait([
      ...compilePolicy(FIXTURE, BACKENDS).policies,
      STUB_PERMIT,
    ]);
    if (applied !== true) return applied;
    const s = await opened(AGENT, "t-allow");
    const stub = await readUri(s, "stub://probe.txt");
    const ui = await readUri(s, "ui://stub/app.html");
    if (stub.result?.contents === undefined) return `stub read ${stub.status}`;
    return ui.result?.contents === undefined
      ? true
      : `ui:// served: ${JSON.stringify(ui.result)}`;
  });

  await check("resources_pass_through", async () => {
    const got = await readUri(
      await opened(AGENT, "t-allow"),
      "stub://probe.txt",
    );
    const c = got.result?.contents?.[0];
    return got.status === 200 &&
      c?.uri === "stub://probe.txt" &&
      c.text === "STUB:stub://probe.txt"
      ? true
      : `${got.status} ${JSON.stringify(got.result)}`;
  });

  await check("read_meta_tolerated", async () => {
    const got = await readUri(
      await opened(AGENT, "t-allow"),
      "stub://probe.txt",
      { "io.openwork/skills": { known: {} } },
    );
    console.log(`  backend saw _meta: ${JSON.stringify(got.result?._meta)}`);
    return got.status === 200 && got.result?.contents !== undefined
      ? true
      : `${got.status} ${JSON.stringify(got.result)}`;
  });

  await check("excluded_backend_resources_readable", async () => {
    const s = await opened(AGENT, "t-allow");
    const got = await readUri(s, "skill://hidden-stub/SKILL.md");
    const names = await s.toolNames();
    if (names.some((n) => n.startsWith("resource-stub-hidden_")))
      return `hidden tools listed: ${names.join(",")}`;
    return got.status === 200 &&
      got.result?.contents?.[0]?.text === "STUB:skill://hidden-stub/SKILL.md"
      ? true
      : `${got.status} ${JSON.stringify(got.result)}`;
  });

  await recordResourceLists("stub permit");

  await check("restore_fixture", () =>
    applyAndWait(compilePolicy(FIXTURE, BACKENDS).policies),
  );

  // Task 5: the helper's catalog through vMCP under the compiled policy alone.
  await check("helper_resources_through_vmcp", async () => {
    for (const t of ["t-allow", "t-deny"]) {
      const r = await replaySkillCatalogRead(
        `http://${HOST}${AGENT}`,
        t,
        gatewayFetch,
      );
      if (!r.ok || r.skills !== 1) return `${t}: ${JSON.stringify(r)}`;
    }
    const s = await opened(AGENT, "t-allow");
    const index = await readUri(s, "skill://index.json");
    const entry = (
      JSON.parse(index.result?.contents?.[0]?.text ?? "{}") as {
        skills?: { url: string; digest: string }[];
      }
    ).skills?.[0];
    if (entry === undefined) return `no index entry ${index.status}`;
    const md = await readUri(s, entry.url);
    const text = md.result?.contents?.[0]?.text ?? "";
    const digest = `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
    return digest === entry.digest
      ? true
      : `served ${digest}, index says ${entry.digest}`;
  });

  // aa-stub lists its own skill://index.json. vMCP keeps the first backend by byte-sorted name, and 0-openwork-helper sorts before every letter-first name.
  await check("skill_index_not_shadowed", async () => {
    const got = await readUri(
      await opened(AGENT, "t-allow"),
      "skill://index.json",
    );
    const text = got.result?.contents?.[0]?.text ?? "";
    console.log(`RECORD skill_index_owner ${text.slice(0, 200)}`);
    return text.includes("smoke-skill") && !text.includes("STUB:")
      ? true
      : `${got.status} ${text.slice(0, 200)}`;
  });

  await check("agent_index_through_vmcp", async () => {
    for (const t of ["t-allow", "t-deny"]) {
      const r = await replayAgentIndexRead(
        `http://${HOST}${AGENT}`,
        t,
        gatewayFetch,
      );
      if (!r.ok || r.agents !== 32) return `${t}: ${JSON.stringify(r)}`;
    }
    const started = Date.now();
    const got = await readUri(
      await opened(AGENT, "t-allow"),
      "agent://index.json",
    );
    const text = got.result?.contents?.[0]?.text ?? "{}";
    console.log(
      `RECORD agent_index_size ${Buffer.byteLength(text)} bytes in ${Date.now() - started} ms`,
    );
    const { agents } = JSON.parse(text) as {
      agents: { pluginId: string; instructions: string }[];
    };
    return agents.every((a) => a.pluginId === "plg_orgagents") &&
      agents.some((a) => a.instructions === "SMOKE-AGENT-BODY") &&
      agents.filter((a) => a.instructions === '"\n'.repeat(16 * 1024))
        .length === 31
      ? true
      : `entries ${JSON.stringify(agents).slice(0, 300)}`;
  });

  // The stubs list this URI, so only the exact permit stands between it and a member.
  await check("agent_read_exact_only", async () => {
    const got = await readUri(
      await opened(AGENT, "t-allow"),
      "agent://stub/other.json",
    );
    return got.status === 403 && got.result?.contents === undefined
      ? true
      : `served: ${JSON.stringify(got.result)}`;
  });

  // aa-stub lists its own agent://index.json too.
  await check("agent_index_not_shadowed", async () => {
    const got = await readUri(
      await opened(AGENT, "t-allow"),
      "agent://index.json",
    );
    const text = got.result?.contents?.[0]?.text ?? "";
    console.log(`RECORD agent_index_owner ${text.slice(0, 200)}`);
    return text.includes("SMOKE-AGENT-BODY") && !text.includes("STUB:")
      ? true
      : `${got.status} ${text.slice(0, 200)}`;
  });

  // Task 5b: the canary principal (no user, no groups) reads the two indexes and nothing else, decided by cedar-go.
  await check("canary_reads_only_the_index", async () => {
    const r = await replaySkillCatalogRead(
      `http://${HOST}${AGENT}`,
      "t-canary",
      gatewayFetch,
    );
    if (!r.ok || r.skills !== 1) return `index: ${JSON.stringify(r)}`;
    const s = await opened(AGENT, "t-canary");
    const index = await readUri(s, "skill://index.json");
    const agents = await readUri(s, "agent://index.json");
    if (agents.result?.contents === undefined)
      return `agent index: ${agents.status}`;
    const url = (
      JSON.parse(index.result?.contents?.[0]?.text ?? "{}") as {
        skills?: { url: string }[];
      }
    ).skills?.[0]?.url;
    if (url === undefined) return `no index entry ${index.status}`;
    const member = await readUri(await opened(AGENT, "t-allow"), url);
    if (member.result?.contents === undefined)
      return `a member cannot read ${url}: ${member.status}`;
    const md = await readUri(s, url);
    if (md.result?.contents !== undefined) return `${url} served to the canary`;
    // The policy lets the canary read this URI, and its forbid hides templates that match it: a 200 not-found, not a 403 deny.
    const absent = await readUri(
      s,
      "skill://open-cowork-canary-absent/SKILL.md",
    );
    if (absent.status !== 200 || absent.result?.contents !== undefined)
      return `absent skill URI: ${absent.status}`;
    const names = await s.toolNames();
    if (names.length > 0) return `tools listed: ${names.join(",")}`;
    const call = await s.call("tools/call", {
      name: "get_skill",
      arguments: { name: "smoke-skill" },
    });
    return call.r.status === 403
      ? true
      : `get_skill ${call.r.status} ${call.r.text.slice(0, 200)}`;
  });

  await check("helper_hidden", async () => {
    const s = await opened(AGENT, "t-allow");
    const names = await s.toolNames();
    if (names.some((n) => n.startsWith("0-openwork-helper_")))
      return `listed ${names.join(",")}`;
    const call = await s.call("tools/call", {
      name: "0-openwork-helper_search_capabilities",
      arguments: {},
    });
    return call.body?.result !== undefined &&
      !JSON.stringify(call.body).includes("isError")
      ? `raw helper tool callable: ${call.r.text.slice(0, 200)}`
      : true;
  });

  await check("t-deny", async () => {
    const s = await opened(AGENT, "t-deny");
    const names = await s.toolNames();
    if (
      names.sort().join(",") !==
      "execute_capability,get_skill,list_skills,search_capabilities"
    )
      return `tools ${names.join(",")}`;
    const call = await http(
      "POST",
      AGENT,
      s.headers(),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "yardstick_echo", arguments: {} },
      }),
    );
    return call.status === 403
      ? true
      : `tools/call ${call.status} ${call.text.slice(0, 200)}`;
  });

  await check("t-auto", async () => {
    const s = await opened(AGENT, "t-auto");
    const names = await s.toolNames();
    if (names.some((n) => n.startsWith("yardstick_")))
      return `yardstick listed for automation: ${names.join(",")}`;
    if (!names.includes("search_capabilities"))
      return `composites missing: ${names.join(",")}`;
    const call = await http(
      "POST",
      AGENT,
      s.headers(),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "yardstick_echo", arguments: {} },
      }),
    );
    return call.status === 403
      ? true
      : `tools/call ${call.status} ${call.text.slice(0, 200)}`;
  });

  // D106: a live artifact calls as the server's runner does, on this route, in one request with no session and no tools/list.
  await check("artifact_reads_only", async () => {
    const PROTOCOL = "2026-07-28";
    const bad: string[] = [];
    for (const [name, status] of [
      ["resource-stub_show_app", 200],
      // Granted to the member, but not marked read-only.
      ["yardstick_echo", 403],
      ["execute_capability", 403],
      ["get_skill", 403],
      ["list_skills", 403],
      ["search_capabilities", 403],
    ] as const) {
      const r = await http(
        "POST",
        TOOLS,
        {
          ...new Session(TOOLS, "t-artifact").headers(),
          "mcp-protocol-version": PROTOCOL,
          "mcp-method": "tools/call",
          "mcp-name": name,
        },
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name,
            arguments: {},
            _meta: {
              "io.modelcontextprotocol/protocolVersion": PROTOCOL,
              "io.modelcontextprotocol/clientInfo": {
                name: "smoke",
                version: "1",
              },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      );
      const result = parse(r)?.result;
      const answered =
        r.status !== 200 || (result !== undefined && result.isError !== true);
      if (r.status !== status || !answered)
        bad.push(`${name} ${r.status} ${r.text.slice(0, 160)}, want ${status}`);
    }
    return bad.length === 0 ? true : bad.join("; ");
  });

  // D47: an owner's blocks ride the agent token's scope; vMCP enforces them with compilePolicy's static forbids.
  const callStatus = async (token: string, name: string) => {
    const s = await opened(AGENT, token);
    const { r, body } = await s.call("tools/call", { name, arguments: {} });
    return r.status === 200 && body?.result === undefined ? 0 : r.status;
  };
  const expectCalls = async (
    token: string,
    want: Record<string, number>,
  ): Promise<string | true> => {
    const bad: string[] = [];
    for (const [name, status] of Object.entries(want)) {
      const got = await callStatus(token, name);
      if (got !== status) bad.push(`${name} ${got}, want ${status}`);
    }
    return bad.length === 0 ? true : `${token}: ${bad.join("; ")}`;
  };

  await check("block_forbids_live", async () => {
    const live: string[] = kjson("get", "mcpauthzconfig", "mcp-policy").spec
      .config.policies;
    const missing = [
      "agent-block-tool",
      ...BACKENDS.map((b) => `agent-block-backend-${b}`),
    ].filter((id) => !live.some((p) => p.startsWith(`@id("${id}")`)));
    return missing.length === 0 ? true : `missing ${missing.join(",")}`;
  });

  await check("block_tool_scope", async () => {
    const names = await (await opened(AGENT, "t-block-tool")).toolNames();
    if (names.includes("resource-stub_show_app"))
      return `blocked tool listed: ${names.join(",")}`;
    return expectCalls("t-block-tool", {
      "resource-stub_show_app": 403,
      "resource-stub_show_note": 200,
    });
  });

  // A desktop principal, so yardstick_echo (not read-only) isn't also refused by the automation guardrail.
  await check("block_backend_scope", () =>
    expectCalls("t-block-backend", {
      "resource-stub_show_app": 403,
      "resource-stub_show_note": 403,
      yardstick_echo: 200,
    }),
  );

  await check("row_scopes_not_blocked", async () => {
    const auto = await expectCalls("t-auto", {
      "resource-stub_show_app": 200,
      "resource-stub_show_note": 200,
    });
    if (auto !== true) return auto;
    return expectCalls("t-allow", {
      "resource-stub_show_app": 200,
      "resource-stub_show_note": 200,
      yardstick_echo: 200,
    });
  });

  await check("unauthenticated", async () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {},
    });
    const none = await http(
      "POST",
      AGENT,
      { "content-type": "application/json" },
      body,
    );
    const www = String(none.headers["www-authenticate"] ?? "");
    if (
      none.status !== 401 ||
      !/^Bearer/.test(www) ||
      !www.includes("resource_metadata=")
    )
      return `no bearer ${none.status} ${www}`;
    const unknown = await http(
      "POST",
      AGENT,
      { "content-type": "application/json", authorization: "Bearer t-unknown" },
      body,
    );
    return unknown.status === 401 ? true : `unknown token ${unknown.status}`;
  });

  await check("session_renewal", async () => {
    const s = await opened(AGENT, "t-allow");
    const same = new Session(AGENT, "t-allow-2");
    same.id = s.id;
    const ok = await same.call("tools/list");
    const other = new Session(AGENT, "t-other");
    other.id = s.id;
    const no = await other.call("tools/list");
    return ok.r.status === 200 && no.r.status === 404
      ? true
      : `same sub ${ok.r.status}, other sub ${no.r.status}`;
  });

  await check("publish_drops_sessions", async () => {
    const s = await opened(AGENT, "t-allow");
    const changed = compilePolicy(
      [...FIXTURE, g({ id: "c-extra", subject: "smoke-extra" })],
      BACKENDS,
    ).policies;
    const applied = await applyAndWait(changed);
    if (applied !== true) return applied;
    const old = await s.call("tools/list");
    const fresh = new Session(AGENT, "t-allow");
    const { r } = await fresh.init();
    console.log(
      `  old session after publish: ${old.r.status} ${old.r.text.slice(0, 120)}`,
    );
    return old.r.status !== 200 || old.body?.error !== undefined
      ? r.status === 200
        ? true
        : `new initialize ${r.status}`
      : "old session still served";
  });

  await check("action_names_negative", async () => {
    const wrong = compilePolicy(FIXTURE, BACKENDS).policies.map((p) =>
      p
        .replaceAll('"call_tool"', '"tools/call"')
        .replaceAll('"read_tool"', '"tools/list"'),
    );
    const applied = await applyAndWait(wrong);
    if (applied !== true) return applied;
    const s = await opened(AGENT, "t-allow");
    const names = (await s.toolNames()).filter((n) =>
      n.startsWith("yardstick_"),
    );
    const call = await http(
      "POST",
      AGENT,
      s.headers(),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "yardstick_echo", arguments: {} },
      }),
    );
    const restored = await applyAndWait(
      compilePolicy(FIXTURE, BACKENDS).policies,
    );
    if (restored !== true) return `restore: ${restored}`;
    return names.length === 0 && call.status === 403
      ? true
      : `wrong names still allow: listed ${names.join(",")}, call ${call.status}`;
  });

  // Measured on 0.79.1 (2026-12-14) and 0.80.0 (2026-12-17): without the env, vmcp refuses the http
  // introspection URL ("is not HTTPS scheme") and t-allow gets 401, so the env stays. Other versions print this until re-measured.
  if (!["0.79.1", "0.80.0"].includes(VERSION)) {
    console.log(
      "NOTE introspection_http_without_env: re-deploy without INSECURE_DISABLE_URL_VALIDATION by hand and record whether t-allow gets 200.",
    );
  }

  await check("helper_down_hides_composites", async () => {
    // The apply before this restarted vMCP too, so start from a settled status.
    await waitForHelper("ready");
    kubectl("scale", "deploy/smoke-helper", "--replicas=0");
    await waitForHelper("unavailable");
    const down = await replayDesktopProbe(
      `http://${HOST}${AGENT}`,
      "t-allow",
      gatewayFetch,
    );
    kubectl("scale", "deploy/smoke-helper", "--replicas=1");
    await waitForHelper("ready");
    const up = await replayDesktopProbe(
      `http://${HOST}${AGENT}`,
      "t-allow",
      gatewayFetch,
    );
    if (down.ok || down.failure !== "cloud_tools_missing")
      return `with the helper down: ${JSON.stringify(down)}`;
    return up.ok ? true : `after scale-up: ${JSON.stringify(up)}`;
  });

  // The desktop's direct transfers never pass vMCP: our server decides them with evaluateTool, so the two must agree.
  await check("cedar_inprocess_parity", async () => {
    const { policies, text } = compilePolicy(
      [
        ...FIXTURE,
        g({
          id: "p-alice",
          subjectType: "user",
          subject: "u-alice",
          tool: "echo",
          effect: "forbid",
          actions: ["call"],
        }),
        g({
          id: "p-bob",
          subjectType: "user",
          subject: "u-bob",
          actions: ["call"],
        }),
        g({
          id: "p-deny",
          subjectType: "user",
          subject: "u-deny",
          backend: "resource-stub",
          actions: ["call"],
          conditions: { clientKind: "desktop" },
        }),
      ],
      BACKENDS,
    );
    const applied = await applyAndWait(policies);
    if (applied !== true) return applied;
    // The claims vMCP gets, from the endpoint it asks.
    const claimsOf = (token: string) =>
      JSON.parse(
        kubectl(
          "exec",
          "deploy/stub-introspect",
          "--",
          "node",
          "-e",
          `fetch("http://127.0.0.1:8080/oauth/introspect", {
            method: "POST",
            headers: { authorization: "Basic " + btoa("vmcp-tools:smoke-secret") },
            body: new URLSearchParams({ token: "${token}" }),
          }).then((r) => r.text()).then(console.log)`,
        ),
      );
    // [yardstick_echo, resource-stub_show_app]: without it, two evaluators that allow everything would agree.
    const want: Record<string, [string, string]> = {
      "t-allow": ["allow", "allow"],
      "t-deny": ["deny", "allow"],
      "t-alice": ["deny", "allow"],
      "t-bob": ["allow", "deny"],
      "t-block-backend": ["allow", "deny"],
    };
    const bad: string[] = [];
    try {
      for (const [token, expected] of Object.entries(want)) {
        const who = principalFromIntrospection(claimsOf(token));
        for (const [i, target] of [
          { backend: "yardstick", tool: "echo" },
          { backend: "resource-stub", tool: "show_app" },
        ].entries()) {
          const name = `${target.backend}_${target.tool}`;
          const status = await callStatus(token, name);
          const vmcp =
            status === 200 ? "allow" : status === 403 ? "deny" : `${status}`;
          const ours = evaluateTool(
            text,
            who,
            target,
            CEDAR_ACTIONS.call,
            callHints({}),
            "call",
          ).allowed
            ? "allow"
            : "deny";
          const line = `${token}/${name} vmcp=${vmcp} ours=${ours}`;
          console.log(`RECORD cedar_inprocess_parity ${line}`);
          if (vmcp !== ours || ours !== expected[i])
            bad.push(`${line} want=${expected[i]}`);
        }
      }
    } finally {
      const restored = await applyAndWait(
        compilePolicy(FIXTURE, BACKENDS).policies,
      );
      if (restored !== true) bad.push(`restore: ${restored}`);
    }
    return bad.length === 0 ? true : bad.join("; ");
  });

  if (PATCHED) {
    const VIEW = "ui://apps-stub/view.html";
    const OTHER = "ui://apps-stub/other.html";
    const STUB_APP = "ui://stub/app.html";
    // For t-other alone: one page through its named backend. It shows that vMCP routes the page to that backend,
    // so t-allow's 403 under the same live policy can only come from the compiled permit.
    const probePermit = (backend: string, uri: string) =>
      `@id("smoke-probe-${backend}") permit(principal, action == Action::"read_resource", resource in Backend::"${backend}") when { principal has claim_sub && principal.claim_sub == "u-other" && resource has uri && resource.uri == "${uri}" };`;
    const desktop = (token: string) => opened(AGENT, token, APPS_CLIENT);
    // Which backend's page a read returned, or the status when it returned none.
    const answeredBy = async (token: string, uri: string) => {
      const got = await readUri(await desktop(token), uri);
      const contents = got.result?.contents;
      return contents === undefined
        ? `none (${got.status})`
        : (/apps-stub|apps-decoy|STUB:/.exec(contents[0]?.text ?? "")?.[0] ??
            "unknown");
    };

    await check("apps_gated_tool_listed", async () => {
      applyEntries("apps-stub:apps-stub");
      await waitFor("apps-stub healthy", async () =>
        backendHealthy("apps-stub"),
      );
      const applied = await applyAndWait([
        ...compilePolicy(
          [
            ...FIXTURE,
            g({
              id: "d-apps",
              backend: "apps-stub",
              actions: ["call", "read"],
            }),
          ],
          [...BACKENDS, "apps-stub"],
          [{ backend: "apps-stub", uri: VIEW }],
        ).policies,
        probePermit("apps-stub", OTHER),
        // aa-stub also lists this page and sorts before resource-stub, so vMCP routes it there.
        probePermit("aa-stub", STUB_APP),
        probePermit("0-apps-decoy", VIEW),
      ]);
      if (applied !== true) return applied;
      const names = await (await desktop("t-allow")).toolNames();
      return names.includes("apps-stub_view_gated")
        ? true
        : `tools ${names.join(",")}`;
    });

    await check("apps_extension_declared", async () => {
      const s = await desktop("t-allow");
      const { r } = await s.call("tools/call", {
        name: "apps-stub_caps_seen",
        arguments: {},
      });
      const seen = (
        parse(r)?.result as { content?: { text?: string }[] } | undefined
      )?.content?.[0]?.text;
      if (!seen?.includes('"io.modelcontextprotocol/ui"'))
        return `backend saw ${r.status} ${seen}`;
      const tool = (await s.tools()).find(
        (t) => t.name === "apps-stub_caps_seen",
      );
      return modelOnly(tool) ? true : `caps_seen: ${JSON.stringify(tool)}`;
    });

    const callApp = async (token: string, tool: string) => {
      const { r, body } = await (await desktop(token)).call("tools/call", {
        name: `apps-stub_${tool}`,
        arguments: {},
      });
      const result = body?.result as
        | { content?: unknown; structuredContent?: Record<string, unknown> }
        | undefined;
      if (result?.content === undefined)
        throw new Error(`${token} ${tool}: ${r.status} ${r.text}`);
      return result;
    };

    await check("page_launch_for_desktop_only", async () => {
      const got = await callApp("t-allow", "view_always");
      const launch = {
        connectionId: "apps-stub",
        toolName: "view_always",
        resourceUri: VIEW,
        arguments: {},
      };
      const bad: string[] = [];
      if (
        !isDeepStrictEqual(got.structuredContent, {
          content: got.content,
          launch,
          _meta: { "openwork/mcpApp": launch },
        })
      )
        bad.push(`t-allow: ${JSON.stringify(got)}`);
      const ws = await callApp("t-ws", "view_always");
      if (ws.structuredContent !== undefined)
        bad.push(`t-ws: ${JSON.stringify(ws)}`);
      return bad.length === 0 ? true : bad.join("; ");
    });

    // Only t-other may read this tool's page, so its note shows that the policy alone keeps it from t-allow.
    await check("page_launch_needs_the_permit", async () => {
      const denied = await callApp("t-allow", "view_other");
      const probe = await callApp("t-other", "view_other");
      return denied.structuredContent === undefined &&
        probe.structuredContent?.launch !== undefined
        ? true
        : `t-allow: ${JSON.stringify(denied)}, t-other: ${JSON.stringify(probe)}`;
    });

    await check("apps_item_meta_kept", async () => {
      const got = await readUri(await desktop("t-allow"), VIEW);
      const meta = got.result?.contents?.[0]?._meta as
        | { ui?: { csp?: { connectDomains?: unknown } } }
        | undefined;
      return isDeepStrictEqual(meta?.ui?.csp?.connectDomains, [
        "https://api.example.com",
      ])
        ? true
        : `${got.status} _meta ${JSON.stringify(meta)}`;
    });

    // vMCP filters resources/list by the same permits, so only t-other sees the pages t-allow must not read.
    await check("apps_ui_read_exact_only", async () => {
      const { body } = await (await desktop("t-other")).call("resources/list");
      const listed = (
        (body?.result as { resources?: { uri: string }[] } | undefined)
          ?.resources ?? []
      ).map((r) => r.uri);
      const vetted = await answeredBy("t-allow", VIEW);
      const bad = vetted === "apps-stub" ? [] : [`vetted read: ${vetted}`];
      for (const [uri, page] of [
        [OTHER, "apps-stub"],
        [STUB_APP, "STUB:"],
      ] as const) {
        if (!listed.includes(uri)) bad.push(`${uri} not listed for t-other`);
        const probe = await answeredBy("t-other", uri);
        if (probe !== page) bad.push(`${uri} as t-other: ${probe}`);
        const got = await answeredBy("t-allow", uri);
        if (got !== "none (403)") bad.push(`${uri} as t-allow: ${got}`);
      }
      return bad.length === 0 ? true : bad.join("; ");
    });

    await check("apps_ui_read_not_for_automations", async () => {
      const member = await answeredBy("t-allow", VIEW);
      const ws = await answeredBy("t-ws", VIEW);
      const auto = await answeredBy("t-auto", VIEW);
      return member === "apps-stub" &&
        ws === "apps-stub" &&
        auto === "none (403)"
        ? true
        : `t-allow: ${member}, t-ws: ${ws}, t-auto: ${auto}`;
    });

    // D108: a stolen page credential must open nothing through vMCP. The live policy grants its member apps-stub.
    await check("a_page_credential_reads_only_the_index", async () => {
      const INDEX = "openwork://connect/mcp-servers/index.json";
      const bad: string[] = [];
      const page = await desktop("t-page");
      const index = await readUri(page, INDEX);
      const { servers } = JSON.parse(
        index.result?.contents?.[0]?.text ?? "{}",
      ) as { servers?: { connectionId: string }[] };
      if (servers?.[0]?.connectionId !== "apps-stub")
        bad.push(`index ${index.status} ${JSON.stringify(servers)}`);
      for (const uri of [
        VIEW,
        "skill://index.json",
        "agent://index.json",
        "skill://smoke-skill/SKILL.md",
      ]) {
        const got = await readUri(page, uri);
        if (got.status !== 403) bad.push(`${uri} ${got.status}`);
      }
      const { body } = await page.call("resources/list");
      const listed = (
        body?.result as { resources?: { uri: string }[] } | undefined
      )?.resources?.map((r) => r.uri);
      if (!isDeepStrictEqual(listed, [INDEX]))
        bad.push(`resources ${JSON.stringify(listed)}`);
      const names = await page.toolNames();
      if (names.length > 0) bad.push(`lists ${names.join(",")}`);
      for (const name of ["apps-stub_view_always", "search_capabilities"]) {
        const { r } = await page.call("tools/call", { name, arguments: {} });
        if (r.status !== 403) bad.push(`${name} ${r.status}`);
      }
      for (const token of ["t-allow", "t-ws", "t-auto"]) {
        const got = await readUri(await desktop(token), INDEX);
        if (got.status !== 403) bad.push(`${token} index ${got.status}`);
      }
      return bad.length === 0 ? true : bad.join("; ");
    });

    // "0-apps-decoy" sorts before "apps-stub", so vMCP routes the shared URI to it; the permit names apps-stub.
    await check("apps_ui_shadow", async () => {
      const bad: string[] = [];
      try {
        applyEntries("0-apps-decoy:apps-decoy");
        await waitFor("0-apps-decoy healthy", async () =>
          backendHealthy("0-apps-decoy"),
        );
        // Until the decoy wins the routing, a denial would prove nothing.
        await waitFor(
          "0-apps-decoy to answer t-other",
          async () => (await answeredBy("t-other", VIEW)) === "apps-decoy",
        );
        const vetted = await answeredBy("t-allow", VIEW);
        kubectl("delete", "mcpserverentry", "0-apps-decoy");
        await waitFor(
          "the vetted page after the decoy is gone",
          async () => (await answeredBy("t-allow", VIEW)) === "apps-stub",
        );
        console.log(
          `RECORD apps_ui_shadow probe=apps-decoy vetted=${vetted} after_delete=apps-stub`,
        );
        if (vetted !== "none (403)") bad.push(`t-allow got ${vetted}`);
      } finally {
        dropAddedEntries();
        const restored = await applyAndWait(
          compilePolicy(FIXTURE, BACKENDS).policies,
        );
        if (restored !== true) bad.push(`restore: ${restored}`);
      }
      return bad.length === 0 ? true : bad.join("; ");
    });
  } else {
    console.log("SKIP apps: stock vMCP");
  }

  // Runs last: while these entries exist, 0-decoy owns both indexes and the two not_shadowed checks would fail.
  // Asserts the gap as 0.79.1 and 0.80.0 have it, patched or not: org-skills-read and org-agents-read name a URI and no
  // backend, so they cannot tell the helper's URIs from another backend's. A FAIL means vMCP changed that, or the helper's templates did.
  await check("skill_shadow", async () => {
    applyEntries(...SHADOW_ENTRIES);
    await waitFor("0-decoy and zz-template healthy", async () =>
      ["0-decoy", "zz-template"].every(backendHealthy),
    );
    const s = await opened(AGENT, "t-allow");
    const index = await readUri(s, "skill://index.json");
    const absent = await readUri(
      s,
      "skill://open-cowork-canary-absent/SKILL.md",
    );
    const agents = await readUri(s, "agent://index.json");
    const indexText = index.result?.contents?.[0]?.text ?? "";
    const agentsText = agents.result?.contents?.[0]?.text ?? "";
    const absentText = absent.result?.contents?.[0]?.text ?? "";
    console.log(`RECORD skill_shadow index ${indexText.slice(0, 200)}`);
    console.log(`RECORD skill_shadow agents ${agentsText.slice(0, 200)}`);
    console.log(`RECORD skill_shadow absent ${absentText.slice(0, 200)}`);
    const problems = [
      indexText !== "STUB:skill://index.json" &&
        `index not shadowed: ${index.status} ${indexText.slice(0, 120)}`,
      agentsText !== "STUB:agent://index.json" &&
        `agent index not shadowed: ${agents.status} ${agentsText.slice(0, 120)}`,
      absentText !== "STUB:skill://open-cowork-canary-absent/SKILL.md" &&
        `absent URI not captured: ${absent.status} ${absentText.slice(0, 120)}`,
    ].filter(Boolean);
    return problems.length === 0 ? true : problems.join("; ");
  });

  console.log(
    `DEPLOYMENT=${kubectl("get", "deploy", "-o", "jsonpath={.items[*].metadata.name}")}`,
  );
} finally {
  forward.kill();
  dropAddedEntries();
}

const failed = results.filter((r) => !r.ok);
console.log(`SUMMARY ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length === 0 ? 0 : 1);
