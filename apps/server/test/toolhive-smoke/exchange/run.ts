// Token-exchange spike (P4 Task 15) and the ToolHive-upgrade guard for it. After ../setup.sh and exchange/setup.sh:
//   node --experimental-strip-types apps/server/test/toolhive-smoke/exchange/run.ts
// Prints one `ITEM=<name> PASS|FAIL|INFO <detail>` line per item; exits 1 if any fails.
import { execFileSync, spawn } from "node:child_process";
import { KubeConfig } from "@kubernetes/client-node";
import { compilePolicy, type Grant } from "../../../dist/mcp/cedar/compile.js";
import { k8sPolicyCluster } from "../../../dist/mcp/policy/k8s.js";
import { replayDesktopProbe } from "../probe-replay.ts";

const NS = "xchg";
const PORT = Number(process.env.XCHG_PORT ?? 18483);
const URL_ = `http://127.0.0.1:${PORT}/mcp`;
const EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange";

let failed = 0;
const line = (name: string, verdict: "PASS" | "FAIL" | "INFO", detail = "") => {
  if (verdict === "FAIL") failed += 1;
  console.log(`ITEM=${name} ${verdict} ${detail}`);
};
async function check(
  name: string,
  fn: () => Promise<string | true>,
): Promise<void> {
  try {
    const r = await fn();
    line(name, r === true ? "PASS" : "FAIL", r === true ? "" : r);
  } catch (e) {
    line(name, "FAIL", e instanceof Error ? e.message : String(e));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const kubectl = (...args: string[]) =>
  execFileSync("kubectl", ["-n", NS, ...args], { encoding: "utf8" });

type Logged = {
  at: string;
  basicUser: string | null;
  secretOk: boolean;
  form: Record<string, string>;
};
const stsLog = (): Logged[] =>
  JSON.parse(
    execFileSync(
      "kubectl",
      [
        "get",
        "--raw",
        `/api/v1/namespaces/${NS}/services/stub-sts:8081/proxy/requests`,
      ],
      { encoding: "utf8" },
    ),
  );
const exchanges = (since: number) =>
  stsLog()
    .slice(since)
    .filter((r) => r.form.grant_type === EXCHANGE);

class Session {
  id: string | null = null;
  n = 1;
  readonly token: string;
  constructor(token: string) {
    this.token = token;
  }
  headers(): Record<string, string> {
    return {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      authorization: `Bearer ${this.token}`,
      ...(this.id === null ? {} : { "mcp-session-id": this.id }),
    };
  }
  async call(
    method: string,
    params: unknown = {},
  ): Promise<{
    status: number;
    body: Record<string, unknown> | null;
    text: string;
  }> {
    const res = await fetch(URL_, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ jsonrpc: "2.0", id: this.n++, method, params }),
    });
    if (method === "initialize") this.id = res.headers.get("mcp-session-id");
    const text = await res.text();
    const data = /^data:/m.test(text)
      ? text
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
          .find((d) => d.includes('"id"'))
      : text;
    return { status: res.status, body: data ? JSON.parse(data) : null, text };
  }
  async open(): Promise<number> {
    const r = await this.call("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "xchg", version: "1" },
    });
    if (r.status === 200) {
      await fetch(URL_, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        }),
      });
    }
    return r.status;
  }
  async names(): Promise<string[]> {
    const r = await this.call("tools/list");
    return (
      (r.body?.result as { tools?: { name: string }[] })?.tools ?? []
    ).map((t) => t.name);
  }
  async text(
    tool: string,
  ): Promise<{ status: number; text: string; isError: boolean }> {
    const r = await this.call("tools/call", { name: tool, arguments: {} });
    const result = r.body?.result as
      | { content?: { text?: string }[]; isError?: boolean }
      | undefined;
    return {
      status: r.status,
      text:
        result?.content?.map((c) => c.text).join("") ?? r.text.slice(0, 200),
      isError: result?.isError === true || r.body?.error !== undefined,
    };
  }
}

const grant = (id: string, backend: string): Grant => ({
  id,
  subjectType: "group",
  subject: "smoke-allow",
  backend,
  tool: null,
  effect: "permit",
  actions: ["call", "read"],
  conditions: {},
});

const kc = new KubeConfig();
kc.loadFromDefault();
const cluster = k8sPolicyCluster(kc, {
  introspection: { clientId: "vmcp-tools", clientSecret: "smoke-secret" },
  namespace: NS,
  policyName: "mcp-policy",
  vmcpName: "tools",
  internalPort: 8081,
});

async function publish(grants: Grant[]): Promise<void> {
  const { generation } = await cluster.apply(compilePolicy(grants, []));
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const s = await cluster.readStatus();
    if (
      s.observedGeneration >= generation &&
      s.valid === true &&
      s.configHash !== null &&
      s.vmcpAuthzConfigHash === s.configHash &&
      s.rolloutComplete
    ) {
      await sleep(3_000);
      return;
    }
    await sleep(1_000);
  }
  throw new Error("no completed rollout within 180 s");
}

let forward = spawn(
  "kubectl",
  ["port-forward", "-n", NS, "svc/vmcp-tools", `${PORT}:4483`],
  { stdio: "ignore" },
);
const reforward = async () => {
  // A publish replaces the pod behind the forward.
  forward.kill();
  forward = spawn(
    "kubectl",
    ["port-forward", "-n", NS, "svc/vmcp-tools", `${PORT}:4483`],
    { stdio: "ignore" },
  );
  await sleep(3_000);
};

try {
  await publish([
    grant("a", "echo-a"),
    grant("b", "echo-b"),
    grant("p", "echo-plain"),
  ]);
  await reforward();

  const alice = new Session("t-alice");
  const aliceInit = await alice.open();
  const aliceNames = await alice.names();
  const before = stsLog().length;
  const injected = await alice.text("echo-a_whoami");

  await check("subject_token", async () => {
    const x = exchanges(before).find(
      (r) => r.form.audience === "urn:open-cowork:upstream:a",
    );
    if (x === undefined)
      return "no token exchange for audience a after the call";
    const f = x.form;
    if (f.subject_token !== "t-alice")
      return `subject_token ${f.subject_token}`;
    if (
      f.subject_token_type !== "urn:ietf:params:oauth:token-type:access_token"
    )
      return `subject_token_type ${f.subject_token_type}`;
    if (f.requested_token_type === undefined)
      return "requested_token_type missing";
    if (x.basicUser !== "vmcp-tools" || !x.secretOk)
      return `client auth ${x.basicUser} ${x.secretOk}`;
    return true;
  });

  await check("injected_bearer", async () =>
    injected.text === "Bearer upstream-a-alice"
      ? true
      : `got ${injected.status} ${injected.text}`,
  );

  await check("plain_backend_gets_no_bearer", async () => {
    const mark = stsLog().length;
    const r = await alice.text("echo-plain_whoami");
    if (r.text !== "(no authorization header)")
      return `echo-plain saw: ${r.text}`;
    const extra = exchanges(mark).filter(
      (x) =>
        !["urn:open-cowork:upstream:a", "urn:open-cowork:upstream:b"].includes(
          x.form.audience ?? "",
        ),
    );
    return extra.length === 0
      ? true
      : `unexpected exchange audiences ${extra.map((x) => x.form.audience).join(",")}`;
  });

  await check("failure_isolation", async () => {
    if (aliceInit !== 200) return `initialize ${aliceInit}`;
    if (!aliceNames.includes("echo-a_whoami"))
      return `tools ${aliceNames.join(",")}`;
    const bListed = aliceNames.includes("echo-b_whoami");
    const b = bListed ? await alice.text("echo-b_whoami") : null;
    line(
      "failure_isolation_shape",
      "INFO",
      bListed
        ? `echo-b listed; call status ${b?.status} isError ${b?.isError}: ${b?.text.slice(0, 160)}`
        : "echo-b absent from tools/list",
    );
    const again = await alice.text("echo-a_whoami");
    return again.text === "Bearer upstream-a-alice"
      ? true
      : `echo-a after echo-b: ${again.text}`;
  });

  await check("all_backends_fail", async () => {
    const bob = new Session("t-bob");
    const status = await bob.open();
    const names = status === 200 ? await bob.names() : [];
    line(
      "all_backends_fail_shape",
      "INFO",
      `initialize ${status}; tools ${names.join(",") || "(none)"}`,
    );
    const composites =
      names.includes("search_capabilities") &&
      names.includes("execute_capability");
    line(
      "composites_when_all_exchange_backends_fail",
      "INFO",
      composites ? "composites survive" : "composites missing",
    );
    return true;
  });

  await check("composites_beside_exchange_backends", async () => {
    if (
      !aliceNames.includes("search_capabilities") ||
      !aliceNames.includes("execute_capability")
    )
      return `tools ${aliceNames.join(",")}`;
    const probe = await replayDesktopProbe(URL_, "t-alice");
    if (!probe.ok) return `probe ${probe.failure}`;
    const helperExchange = stsLog().some(
      (r) =>
        r.form.grant_type === EXCHANGE &&
        !String(r.form.audience).startsWith("urn:open-cowork:upstream:"),
    );
    return helperExchange
      ? "an exchange with an unknown audience (the helper?)"
      : true;
  });

  await check("http_token_url", async () => {
    for (const name of ["upstream-a", "upstream-b"]) {
      const cr = JSON.parse(
        kubectl("get", "mcpexternalauthconfig", name, "-o", "json"),
      );
      const bad = (cr.status?.conditions ?? []).find(
        (c: { status: string; type: string }) =>
          c.status === "False" && /valid/i.test(c.type),
      );
      if (bad !== undefined) return `${name}: ${bad.message}`;
      if (!String(cr.spec.tokenExchange.tokenUrl).startsWith("http://"))
        return `${name} tokenUrl is not http://`;
    }
    return injected.text === "Bearer upstream-a-alice"
      ? true
      : "the exchange over http:// did not complete";
  });

  await check("exchange_per_call", async () => {
    const mark = stsLog().length;
    for (let i = 0; i < 3; i++) await alice.text("echo-a_whoami");
    const n = exchanges(mark).filter(
      (x) => x.form.audience === "urn:open-cowork:upstream:a",
    ).length;
    line("exchange_per_call_count", "INFO", `${n} exchanges for 3 calls`);
    return n >= 3
      ? true
      : `only ${n} exchanges for 3 calls (a cache: note its TTL for revocation latency)`;
  });

  await check("health_probe", async () => {
    const mark = stsLog().length;
    await sleep(60_000);
    const probes = stsLog()
      .slice(mark)
      .filter((r) => r.form.grant_type === "client_credentials").length;
    const vmcp = JSON.parse(
      kubectl("get", "virtualmcpserver", "tools", "-o", "json"),
    );
    const backends: { name: string; status?: string; message?: string }[] =
      vmcp.status?.discoveredBackends ?? [];
    line(
      "health_probe_shape",
      "INFO",
      `${probes} client_credentials requests in 60 s; ${backends.map((b) => `${b.name}=${b.status}`).join(" ")}`,
    );
    return true;
  });

  await check("cedar_backend_id", async () => {
    await publish([
      grant("b", "echo-b"),
      grant("p", "echo-plain"),
      grant("o", "other"),
    ]);
    await reforward();
    const s = new Session("t-alice");
    await s.open();
    const denied = await s.call("tools/call", {
      name: "echo-a_whoami",
      arguments: {},
    });
    await publish([
      grant("a", "echo-a"),
      grant("b", "echo-b"),
      grant("p", "echo-plain"),
    ]);
    await reforward();
    const t = new Session("t-alice");
    await t.open();
    const allowed = await t.text("echo-a_whoami");
    return denied.status === 403 && allowed.text === "Bearer upstream-a-alice"
      ? true
      : `without the grant ${denied.status}; with it ${allowed.text}`;
  });
} finally {
  forward.kill();
}

console.log(failed === 0 ? "SUMMARY PASS" : `SUMMARY ${failed} FAIL`);
process.exit(failed === 0 ? 0 : 1);
