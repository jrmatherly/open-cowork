// Runs inside the open-cowork server pod: mgmt.sh pipes it to `node -` there.
// The management key and the service keys stay in this process and are never printed.
const KEYS = "/v8/management/config/access/api-keys";
const BILLING = "/v0/management/plugins/cpa-key-billing";
const { PROXY, CPA_MANAGEMENT_KEY } = process.env;
const [command, ...args] = process.argv.slice(2);

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

/** One request with the management key, or with `bearer`. A redirect could carry the key to another host. */
async function request(method, path, { body, etag, bearer } = {}) {
  try {
    return await fetch(PROXY + path, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(300_000),
      headers: {
        authorization: `Bearer ${bearer ?? CPA_MANAGEMENT_KEY}`,
        ...(body && { "content-type": "application/json" }),
        ...(etag && { "if-match": etag }),
      },
      body: body || undefined,
    });
  } catch (e) {
    // Not e.message: a bad header's message quotes the key.
    throw new Error(
      `${method} ${path.split("?")[0]}: ${e.cause?.code ?? e.name}`,
    );
  }
}

/** The answer's JSON. Errors name the status only: a body can hold keys. */
async function json(res, what) {
  if (!res.ok) fail(`${what} answered ${res.status}`);
  try {
    return await res.json();
  } catch {
    fail(`${what} did not answer JSON`);
  }
}

async function clientKeys() {
  const res = await request("GET", KEYS);
  const keys = await json(res, "access.api-keys");
  if (!Array.isArray(keys) || !keys.every((k) => typeof k === "string"))
    fail("unexpected access.api-keys response");
  return { keys, etag: res.headers.get("etag") };
}

const commands = {
  async call(method, path, body, etag) {
    // The URL parser drops tabs and turns "\\" into "/", which could undo mgmt.sh's path check.
    if (new URL(PROXY + path).pathname !== path.split("?")[0])
      fail("refused: the path is not in its plain form");
    const res = await request(method, path, { body, etag });
    console.error(`HTTP ${res.status}`);
    for (const [name, value] of res.headers) console.error(`${name}: ${value}`);
    console.log(await res.text());
    if (!res.ok) process.exitCode = 1;
  },

  async "sync-keys"() {
    const { keys } = await clientKeys();
    const res = await request("POST", `${BILLING}/keys/sync`, {
      body: JSON.stringify({ keys, allow_empty: false }),
    });
    const answer = await res.json().catch(() => null);
    if (!res.ok || answer === null)
      fail(`sync failed: ${res.status} ${answer?.error?.code ?? ""}`);
    // Counts (p: internal/billing/keys.go:204 @ v1.5.6).
    if (!Number.isInteger(answer.added) || !Number.isInteger(answer.deleted))
      fail("unexpected keys/sync response");
    console.log(`added=${answer.added}\nremoved=${answer.deleted}`);
  },

  async "price-gaps"() {
    const { keys } = await clientKeys();
    if (keys.length === 0) fail("no client key found");
    const catalog = await json(
      await request("GET", "/v1/models", { bearer: keys[0] }),
      "/v1/models",
    );
    const models = (catalog.data ?? []).map((m) => m.id);
    // An empty catalog would otherwise look like no gaps.
    if (models.length === 0)
      fail("/v1/models listed no models (is every upstream login down?)");
    const rows = new Map();
    for (let i = 0; i < models.length; i += 50) {
      const q = new URLSearchParams({ include_custom: "false" });
      for (const id of models.slice(i, i + 50)) q.append("model", id);
      const batch = await json(
        await request("GET", `${BILLING}/prices?${q}`),
        "prices",
      );
      if (!Array.isArray(batch)) fail("unexpected prices response");
      for (const row of batch) rows.set(row.model_id, row);
    }
    const gaps = models.filter((id) => {
      const row = rows.get(id);
      return !row || row.source === "none" || !(row.input_per_1m > 0);
    });
    for (const id of gaps) console.log(id);
    console.error(`${gaps.length} of ${models.length} offered models unpriced`);
  },

  /** Adds or removes one client key, read-modify-write under If-Match. */
  async "edit-key"(op, key) {
    if (!["add", "remove"].includes(op) || !key)
      fail("usage: edit-key add|remove <key>");
    for (let attempt = 1; attempt <= 3; attempt++) {
      const { keys, etag } = await clientKeys();
      if (keys.includes(key) === (op === "add"))
        return console.log(`${op}: nothing to change`);
      // Other writers share this list, so never write it unguarded.
      if (!etag?.startsWith('"')) fail("access.api-keys has no strong etag");
      const next = keys.filter((k) => k !== key);
      if (op === "add") next.push(key);
      const res = await request("PUT", KEYS, {
        body: JSON.stringify(next),
        etag,
      });
      if (res.ok) return console.log(`${op}: ok`);
      console.error(`attempt ${attempt}: write answered ${res.status}`);
    }
    fail("access.api-keys was not changed");
  },

  async "service-keys"(model) {
    const { keys } = await clientKeys();
    let i = 0;
    for (const bearer of keys.filter((k) => !k.startsWith("ocw_k_"))) {
      const status = await request("POST", "/v1/chat/completions", {
        bearer,
        body: JSON.stringify({
          model,
          max_tokens: 10,
          messages: [{ role: "user", content: "say ok" }],
        }),
      }).then(
        (res) => res.status,
        (e) => e.message,
      );
      console.log(`service key ${++i}: ${status} (expect 200)`);
    }
  },
};

if (!PROXY || !CPA_MANAGEMENT_KEY)
  fail("PROXY and CPA_MANAGEMENT_KEY must be set in the pod");
if (!Object.hasOwn(commands, command)) fail(`unknown command ${command}`);
await commands[command](...args).catch((e) => fail(e.message));
