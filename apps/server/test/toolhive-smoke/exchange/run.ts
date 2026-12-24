// Token-exchange spike (P4 Task 15) and the ToolHive-upgrade guard for it. After ../setup.sh and exchange/setup.sh:
//   node --experimental-strip-types apps/server/test/toolhive-smoke/exchange/run.ts
// VMCP_IMAGE as in ../run.ts: set, it adds the check that only the patched vMCP passes.
// Prints one `ITEM=<name> PASS|FAIL|INFO <detail>` line per item; exits 1 if any fails.
import { execFileSync, spawn } from "node:child_process";
import { KubeConfig } from "@kubernetes/client-node";
import { compilePolicy, type Grant } from "../../../dist/mcp/cedar/compile.js";
import { k8sPolicyCluster } from "../../../dist/mcp/policy/k8s.js";
import {
  judgeAgents,
  judgeIndex,
  readSkillIndex,
} from "../../../dist/mcp/skill-canary.js";
import { HELPER_AUDIENCE } from "../../../dist/skills/private.js";
import { replayDesktopProbe } from "../probe-replay.ts";

const NS = "xchg";
const PATCHED = (process.env.VMCP_IMAGE ?? "") !== "";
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
/** One request to a stub's own routes: a GET, or a POST of `body`. */
const ask = (service: string, path: string, body?: object) => {
  const raw = `/api/v1/namespaces/${NS}/services/${service}:8081/proxy/${path}`;
  return JSON.parse(
    execFileSync(
      "kubectl",
      body ? ["create", "--raw", raw, "-f", "-"] : ["get", "--raw", raw],
      {
        encoding: "utf8",
        input: body && JSON.stringify(body),
        // The token service's log passes the 1 MiB default on a cluster used for a few runs.
        maxBuffer: 64 * 1024 * 1024,
      },
    ),
  );
};
const stsLog = (): Logged[] => ask("stub-sts", "requests");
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
  async read(uri: string): Promise<string> {
    const r = await this.call("resources/read", { uri });
    const result = r.body?.result as
      | { contents?: { text?: string }[] }
      | undefined;
    return (
      result?.contents?.[0]?.text ??
      `refused ${r.status} ${JSON.stringify(r.body?.error)}`
    );
  }
  async text(
    tool: string,
    args: object = {},
  ): Promise<{ status: number; text: string; isError: boolean }> {
    const r = await this.call("tools/call", { name: tool, arguments: args });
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

type Secret = {
  id: string;
  capability: string;
  name: string;
  mark: string;
  url: string;
};

const run = Date.now().toString(36);
let members = 0;
/** A member no check has used, so vMCP's per-member cache holds nothing about them. */
function newMember() {
  const who = `${run}${members++}`;
  const sub = `u-${who}`;
  const token = (kind: string) => `ocw_m_${`${who}-${kind}-`.padEnd(43, "0")}`;
  const tokens = { desktop: token("desktop"), automation: token("automation") };
  ask("smoke-helper", "smoke/member", { sub, tokens });
  return {
    async open(kind: keyof typeof tokens): Promise<Session> {
      const s = new Session(tokens[kind]);
      const status = await s.open();
      if (status !== 200) throw new Error(`initialize ${status}`);
      return s;
    },
    /** Saves a private skill. `mark` is in its text and description and nowhere else. */
    save(name: string): Secret {
      const mark = `PRIVATE-${who}`;
      const markdown = `---\nname: ${name}\ndescription: ${mark}\n---\n${mark}\n`;
      const saved = ask("smoke-helper", "smoke/skill", { sub, name, markdown });
      return {
        ...saved,
        name,
        mark,
        url: `skill://private-${saved.id}/SKILL.md`,
      };
    },
  };
}

const indexed = async (
  s: Session,
  name: string,
): Promise<{ url: string } | undefined> =>
  JSON.parse(await s.read("skill://index.json")).skills.find(
    (e: { name: string }) => e.name === name,
  );

/** What an owner's own agent gets. The resource list is not in it: stock vMCP shares that with the member's automations. */
const ALL_WAYS =
  "index list_skills search_capabilities read get_skill:capability get_skill:name";

/** The ways `s` learns of `x`. Throws unless `s` gets the organization's skill, so a dead helper is no pass. */
async function waysTo(s: Session, x: Secret): Promise<string> {
  const told: Record<string, string> = {
    index: await s.read("skill://index.json"),
    list_skills: (await s.text("list_skills")).text,
    search_capabilities: (
      await s.text("search_capabilities", { query: x.name })
    ).text,
    "resources/list": (await s.call("resources/list")).text,
    "resources/templates/list": (await s.call("resources/templates/list")).text,
  };
  for (const k of ["index", "list_skills", "resources/list"])
    if (!told[k]?.includes("smoke-org"))
      throw new Error(`${k} has no organization skill: ${told[k]}`);
  // A refusal of these repeats what was asked for, so only the skill's own text counts.
  const asked: Record<string, string> = {
    read: await s.read(x.url),
    "get_skill:capability": (await s.text("get_skill", { name: x.capability }))
      .text,
    "get_skill:name": (await s.text("get_skill", { name: x.name })).text,
  };
  return [
    ...Object.keys(told).filter((k) =>
      [x.name, x.id, x.mark].some((part) => told[k]?.includes(part)),
    ),
    ...Object.keys(asked).filter((k) => asked[k]?.includes(x.mark)),
  ].join(" ");
}

/** vMCP keeps a member's view for 30 s. A slower run would not test it. */
const inCacheWindow = (since: number): string | true =>
  Date.now() - since < 30_000
    ? true
    : `took ${Date.now() - since} ms, longer than vMCP's cache`;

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
        ![
          "urn:open-cowork:upstream:a",
          "urn:open-cowork:upstream:b",
          HELPER_AUDIENCE,
        ].includes(x.form.audience ?? ""),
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
    return composites
      ? true
      : "the helper's exchange answers t-bob, but the composites are missing";
  });

  await check("composites_beside_exchange_backends", async () => {
    if (
      !aliceNames.includes("search_capabilities") ||
      !aliceNames.includes("execute_capability")
    )
      return `tools ${aliceNames.join(",")}`;
    const probe = await replayDesktopProbe(URL_, "t-alice");
    if (!probe.ok) return `probe ${probe.failure}`;
    return exchanges(0).some((r) => r.form.audience === HELPER_AUDIENCE)
      ? true
      : "no exchange for the helper's audience";
  });

  await check("private_skill_open_session", async () => {
    const m = newMember();
    const s = await m.open("desktop");
    await indexed(s, "smoke-org");
    const ways = await waysTo(s, m.save("made-later"));
    return ways === ALL_WAYS ? true : `the owner's open session has: ${ways}`;
  });

  await check("org_skill_open_session", async () => {
    const s = await newMember().open("desktop");
    await indexed(s, "smoke-org");
    const name = `org-${run}`;
    ask("smoke-helper", "smoke/org", { name });
    const entry = await indexed(s, name);
    if (entry === undefined) return `${name} is not in the index`;
    const text = await s.read(entry.url);
    return text.includes(`ORG-BODY-${name}`) ? true : text;
  });

  await check("private_skill_owner_only", async () => {
    const owner = newMember();
    const secret = owner.save("owner-only");
    const own = await waysTo(await owner.open("desktop"), secret);
    if (own !== ALL_WAYS) return `the owner has: ${own}`;
    const other = await newMember().open("desktop");
    const ways = await waysTo(other, secret);
    if (ways !== "") return `another member has: ${ways}`;
    const unknown = `plg_${"0".repeat(32)}`;
    const foreign = await other.read(secret.url);
    const absent = await other.read(secret.url.replace(secret.id, unknown));
    return foreign.replaceAll(secret.id, unknown) === absent
      ? true
      : `a real id answers ${foreign}, an unknown one ${absent}`;
  });

  await check("private_skill_not_shared_by_cache", async () => {
    const [a, b] = [newMember(), newMember()];
    const [ofA, ofB] = [a.save("only-a"), b.save("only-b")];
    const since = Date.now();
    const sessions = {
      "a's desktop": await a.open("desktop"),
      "b's desktop": await b.open("desktop"),
      "a's automation": await a.open("automation"),
    };
    const got: string[] = [];
    for (const [who, s] of Object.entries(sessions))
      for (const x of [ofA, ofB]) {
        const ways = await waysTo(s, x);
        if (ways !== "") got.push(`${who} has ${x.name}: ${ways}`);
      }
    const want = [
      `a's desktop has only-a: ${ALL_WAYS}`,
      `b's desktop has only-b: ${ALL_WAYS}`,
    ];
    return got.join("; ") === want.join("; ")
      ? inCacheWindow(since)
      : got.join("; ");
  });

  await check("automation_sees_no_private_name", async () => {
    for (const order of [
      ["desktop", "automation"],
      ["automation", "desktop"],
    ] as const) {
      const m = newMember();
      const secret = m.save("not-for-automations");
      const since = Date.now();
      for (const kind of order) {
        const ways = await waysTo(await m.open(kind), secret);
        if (ways !== (kind === "desktop" ? ALL_WAYS : ""))
          return `${order[0]} first: the ${kind} has: ${ways}`;
      }
      const timely = inCacheWindow(since);
      if (timely !== true) return timely;
    }
    return true;
  });

  // Part 7 of images/vmcp's patch. Stock vMCP serves the automation's view to the desktop, whose session then keeps it.
  if (PATCHED) {
    await check("refused_client_hides_nothing", async () => {
      const m = newMember();
      const since = Date.now();
      const automation = await (await m.open("automation")).names();
      if (!automation.includes("echo-plain_whoami"))
        return `the automation has ${automation.join(",")}`;
      if (automation.includes("echo-a_whoami"))
        return "the automation has echo-a, whose exchange refuses it";
      const desktop = await m.open("desktop");
      const names = await desktop.names();
      if (!names.includes("echo-a_whoami"))
        return `after the automation, the desktop has ${names.join(",")}`;
      const r = await desktop.text("echo-a_whoami");
      if (r.text !== "Bearer upstream-a-member") return `echo-a: ${r.text}`;
      const again = await (await m.open("automation")).names();
      if (again.includes("echo-a_whoami"))
        return "after the desktop, the automation has echo-a";
      return inCacheWindow(since);
    });
  } else console.log("SKIP refused_client_hides_nothing: stock vMCP");

  await check("connect_card_through_composite", async () => {
    const m = newMember();
    const ask = async (kind: "desktop" | "automation") =>
      (
        await (
          await m.open(kind)
        ).call("tools/call", {
          name: "search_capabilities",
          arguments: { query: "connect github", intent: "connect" },
        })
      ).body?.result as {
        content?: { text?: string }[];
        structuredContent?: {
          text?: string;
          connectionStatus?: { connectionId?: string };
        };
      };
    const r = await ask("desktop");
    const got = r?.structuredContent;
    if (got?.connectionStatus?.connectionId !== "github")
      return `the desktop got ${JSON.stringify(r)}`;
    if (!got.text?.includes("already listed"))
      return `the card lost the search text: ${got.text}`;
    if (!r.content?.some((c) => c.text?.includes('"connectionStatus"')))
      return "the card is not in the text item";
    const other = JSON.stringify(await ask("automation"));
    return other.includes("already listed") &&
      !other.includes("connectionStatus")
      ? true
      : `the automation got ${other}`;
  });

  // After the checks above, so there are private skills to leak.
  await check("canary_with_exchange", async () => {
    const mark = stsLog().length;
    const read = await readSkillIndex(URL_, "t-canary", fetch);
    const ours = ask("smoke-helper", "smoke/catalog");
    const { index, absent } = judgeIndex(ours, read);
    const { agents } = judgeAgents(ours, read.agents);
    if (index !== "ours" || absent !== "missing" || agents !== "ours")
      return `index ${index}, absent skill ${absent}, agents ${agents}`;
    return exchanges(mark).some(
      (r) =>
        r.form.audience === HELPER_AUDIENCE &&
        r.form.subject_token === "t-canary",
    )
      ? true
      : "the canary's token was not exchanged for the helper";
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
