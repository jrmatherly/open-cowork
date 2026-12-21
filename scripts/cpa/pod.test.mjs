// Runs the real scripts with a `kubectl` that runs the pod's command here, against a fake proxy.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, beforeEach, test } from "node:test";

const KEYS = "/v8/management/config/access/api-keys";
const BILLING = "/v0/management/plugins/cpa-key-billing";
const MGMT_KEY = "mgmt-secret";
const dir = mkdtempSync(join(tmpdir(), "cpa-test-"));
let keys;
let etag;
let calls;
let conflicts;
let tagged;
let synced;
let refuse;
let server;
let url;

const priced = { source: "reference", input_per_1m: 3 };
const rows = {
  good: priced,
  zero: { source: "custom", input_per_1m: 0 },
  none: { source: "none", input_per_1m: 5 },
};

function answer(req, body) {
  const { pathname, searchParams } = new URL(req.url, url);
  const bearer = req.headers.authorization?.slice(7);
  calls.push({ method: req.method, path: req.url, bearer, body });
  if (pathname === "/v1/models" && bearer === keys[0])
    return [200, { data: [...Object.keys(rows), "missing"].map((id) => ({ id })) }];
  if (pathname === "/v1/chat/completions")
    return [bearer === "svc-bad" ? 401 : 200, {}];
  if (bearer !== MGMT_KEY) return [401, { error: "bad key" }];
  if (pathname === KEYS && req.method === "GET") return [200, keys];
  if (pathname === KEYS && req.method === "PUT") {
    if (refuse(JSON.parse(body))) return [500, {}];
    if (conflicts > 0) {
      conflicts--;
      etag++;
    }
    if (req.headers["if-match"] !== `"${etag}"`) return [412, {}];
    keys = JSON.parse(body);
    return [200, {}];
  }
  if (pathname === `${BILLING}/keys/sync`)
    return synced;
  if (pathname === `${BILLING}/prices`)
    return [
      200,
      searchParams
        .getAll("model")
        .filter((id) => rows[id])
        .map((id) => ({ model_id: id, ...rows[id] })),
    ];
  if (pathname === "/v8/management/plugins") return [200, { plugins: [] }];
  return [404, { error: "not found" }];
}

before(async () => {
  writeFileSync(
    join(dir, "kubectl"),
    '#!/bin/sh\necho "$*" >>"$KUBECTL_LOG"\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n',
  );
  // The public route: every request is refused.
  writeFileSync(join(dir, "curl"), "#!/bin/sh\nprintf 404\n");
  for (const f of ["kubectl", "curl"]) chmodSync(join(dir, f), 0o755);
  writeFileSync(join(dir, "key"), "pilot-key");
  server = createServer(async (req, res) => {
    if (req.headers.authorization === "Bearer svc-down")
      return void req.socket.destroy();
    let body = "";
    for await (const c of req) body += c;
    // The etag of the list as read, so a conflict shows on the write.
    const tag = `"${etag}"`;
    const [status, json] = answer(req, body);
    res.writeHead(status, {
      "content-type": "application/json",
      ...(tagged && { etag: tagged === "weak" ? `W/${tag}` : tag }),
    });
    res.end(JSON.stringify(json));
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true });
});
beforeEach(() => {
  keys = ["svc-1", "svc-bad", "ocw_k_member"];
  etag = 1;
  calls = [];
  conflicts = 0;
  tagged = true;
  synced = [200, { added: 1, deleted: 2 }];
  refuse = () => false;
});

function run(file, args, env = {}) {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        env: {
          PATH: `${dir}${delimiter}${process.env.PATH}`,
          HOME: dir,
          PILOT_STATE: dir,
          COWORK_HOST: "cowork.test",
          KUBECTL_LOG: join(dir, "log"),
          CPA_PROXY_URL: url,
          CPA_MANAGEMENT_KEY: MGMT_KEY,
          ...env,
        },
      },
      (e, stdout, stderr) => {
        const out = stdout + stderr;
        for (const secret of [MGMT_KEY, "svc-", "ocw_k_member"])
          assert.ok(!out.includes(secret), `printed ${secret}: ${out}`);
        resolve({ code: e?.code ?? 0, stdout, stderr });
      },
    );
  });
}
const mgmt = (...args) => run(join(import.meta.dirname, "mgmt.sh"), args);
const pilot = (...args) =>
  run(join(import.meta.dirname, "pilot-key-billing.sh"), args);

test("a call prints the status, headers and body, and fails on a 4xx", async () => {
  const ok = await mgmt("get", "/v8/management/plugins");
  assert.equal(ok.code, 0);
  assert.equal(ok.stdout, '{"plugins":[]}\n');
  assert.match(ok.stderr, /^HTTP 200\n[\s\S]*etag: "1"/);
  await mgmt("POST", `${BILLING}/plans`, '{"name":"pilot"}');
  assert.equal(calls.at(-1).body, '{"name":"pilot"}');
  const missing = await mgmt("GET", `${BILLING}/plans`);
  assert.equal(missing.code, 1);
  assert.match(missing.stdout, /not found/);
});

test("paths outside the runbook reach nothing", async () => {
  for (const path of [
    KEYS,
    "/v0/management/api-keys",
    "/v0/management/plugins",
    `${BILLING}/keys/sync`,
    `${BILLING}/keys/../../../config`,
    `${BILLING}/keys/.\t./.\t./.\t./config`,
    `${BILLING}/keys/x\\..`,
    `${BILLING}/keys\\sync`,
    `${BILLING}/keys/\tsync`,
  ])
    assert.equal((await mgmt("GET", path)).code, 1, path);
  assert.deepEqual(calls, []);
});

test("both scripts run in the server pod's app container", async () => {
  await mgmt("sync-keys");
  await pilot("service-keys");
  const target = "exec -i -n open-cowork deploy/open-cowork -c app -- env PROXY=";
  const lines = readFileSync(join(dir, "log"), "utf8").trim().split("\n");
  for (const line of lines.slice(-2)) assert.ok(line.startsWith(target), line);
});

test("sync-keys sends the whole list and prints only counts", async () => {
  assert.equal((await mgmt("sync-keys")).stdout, "added=1\nremoved=2\n");
  assert.deepEqual(JSON.parse(calls.at(-1).body), { keys, allow_empty: false });
  synced = [200, { ok: true }];
  assert.equal((await mgmt("sync-keys")).code, 1);
  synced = [409, { error: { code: "key_conflict", message: "svc-1" }, added: 0, deleted: 0 }];
  assert.match((await mgmt("sync-keys")).stderr, /sync failed: 409 key_conflict\n/);
});

test("price-gaps lists models with no usable price", async () => {
  const r = await mgmt("price-gaps");
  assert.equal(r.stdout, "zero\nnone\nmissing\n");
  assert.match(r.stderr, /3 of 4 offered models unpriced/);
});

test("edit-key retries a conflict and keeps the other keys", async () => {
  conflicts = 1;
  assert.equal((await mgmt("edit-key", "add", "new")).stdout, "add: ok\n");
  assert.deepEqual(keys, ["svc-1", "svc-bad", "ocw_k_member", "new"]);
  await mgmt("edit-key", "remove", "new");
  assert.deepEqual(keys, ["svc-1", "svc-bad", "ocw_k_member"]);
});

test("edit-key writes nothing when there is no change or no etag", async () => {
  await mgmt("edit-key", "add", "svc-1");
  await mgmt("edit-key", "remove", "absent");
  for (const bad of [["remove"], ["Add", "new"], ["delete", "svc-1"], ["add"]])
    assert.equal((await mgmt("edit-key", ...bad)).code, 1, bad.join(" "));
  for (tagged of [false, "weak"])
    assert.equal((await mgmt("edit-key", "add", "new")).code, 1);
  assert.deepEqual(new Set(calls.map((c) => c.method)), new Set(["GET"]));
});

test("a key write that never lands fails", async () => {
  conflicts = 3;
  assert.equal((await mgmt("edit-key", "add", "new")).code, 1);
  const down = { CPA_PROXY_URL: "http://127.0.0.1:1" };
  const r = await run(join(import.meta.dirname, "mgmt.sh"), ["edit-key", "remove", "x"], down);
  assert.equal(r.code, 1);
});

test("setup says when it leaves the pilot key behind", async () => {
  synced = [500, {}];
  const r = await pilot("setup");
  assert.equal(r.code, 1);
  assert.ok(keys.includes("pilot-key"));
  assert.match(r.stderr, /run cleanup/);
});

test("cleanup removes the pilot key", async () => {
  keys.push("pilot-key");
  await pilot("cleanup");
  assert.ok(!keys.includes("pilot-key"));
});

test("route removes its carrier key, and says so when it can't", async () => {
  const carrier = () => keys.find((k) => k.startsWith("pilot-carrier-"));
  const ok = await pilot("route");
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(carrier(), undefined);
  assert.doesNotMatch(ok.stderr, /WARNING/);
  refuse = (next) => carrier() !== undefined && next.length < keys.length;
  const left = await pilot("route");
  assert.equal(left.code, 1);
  assert.ok(carrier());
  assert.match(left.stderr, /WARNING: .*pilot-carrier-/);
});

test("service-keys tries each service key and no member key", async () => {
  keys = ["svc-1", "svc-down", "ocw_k_member", "svc-bad"];
  const r = await pilot("service-keys");
  assert.equal(
    r.stdout,
    "service key 1: 200 (expect 200)\n" +
      "service key 2: POST /v1/chat/completions: UND_ERR_SOCKET (expect 200)\n" +
      "service key 3: 401 (expect 200)\n",
  );
});

test("a refused management key fails without printing it", async () => {
  keys = [];
  const r = await run(join(import.meta.dirname, "mgmt.sh"), ["price-gaps"], {
    CPA_MANAGEMENT_KEY: "wrong",
  });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /access.api-keys answered 401/);
  assert.ok(!r.stderr.includes("wrong"));
});
