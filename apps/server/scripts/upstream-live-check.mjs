// Checks one upstream connector against the live vendor: sign-in, code exchange, MCP tools, refresh, revoke.
// Usage: node apps/server/scripts/upstream-live-check.mjs <id> [--port 8765] [--paste] [--dry-run | --register]
// shortcut: no automated test; the live run is its check. Add one if it grows past one flow.
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { parseArgs } from "node:util";
import * as oauth from "oauth4webapi";
import { discoverAndRegister } from "../dist/upstream/dcr.js";
import {
  buildAuthorizeUrl,
  exchangeCode,
  refresh,
  revokeAtProvider,
  validateCallback,
} from "../dist/upstream/oauth-client.js";
import {
  isProviderId,
  PROVIDER_CATALOGUE,
  redirectUriFor,
} from "../dist/upstream/providers.js";

const TIMEOUT_MS = 10_000;
const MAX_PAGES = 50;
const HINT =
  "The vendor may still hold a live grant: remove the app's access in the vendor's account settings.";

let step = "config";
let revokeError = null;
let grantMayRemain = false;
const secrets = [];
/** Scopes, tool names and error codes come from the vendor, which could echo a secret in them. */
const redact = (text) =>
  secrets
    .filter((s) => s && s.length >= 8)
    .reduce((t, s) => t.replaceAll(s, "[redacted]"), text);

const failure = (code) => Object.assign(new Error(code), { code });
const vendorFailure = (code) =>
  failure(/^(?:[a-z_]{1,40}|http_\d{3})$/.test(code) ? code : "vendor_error");

/** Never the message: it can quote a token or the callback. */
function codeOf(e) {
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return "timeout";
  if (typeof e?.code === "string") return e.code;
  if (e?.cause instanceof Error && typeof e.cause.code === "string")
    return e.cause.code;
  return e?.name ?? "error";
}

function env(name) {
  const value = process.env[name];
  if (!value) throw failure(`missing_env ${name}`);
  return value;
}

/** The fields of a throwaway client: held in memory here, and left behind at the vendor. */
async function registerThrowaway(provider) {
  step = "register";
  return discoverAndRegister(provider, fetch).catch((e) => {
    if (e instanceof oauth.ResponseBodyError) throw vendorFailure(e.error);
    // discoverAndRegister's own errors carry no code.
    throw e.name === "Error" ? failure("invalid_registration") : e;
  });
}

/** Answers the one callback's query. `signInLink` may register a client, so it runs only once the port is ours. */
async function loopbackCallback(port, redirectUri, signInLink) {
  const path = new URL(redirectUri).pathname;
  const { promise, resolve } = Promise.withResolvers();
  const server = createServer((req, res) => {
    if (req.method !== "GET" || !req.url.startsWith(`${path}?`)) {
      res.writeHead(404).end();
      return;
    }
    res
      .writeHead(200, {
        "content-type": "text/plain",
        "cache-control": "no-store",
      })
      .end("Received. Return to the terminal.", () =>
        resolve(new URLSearchParams(req.url.slice(path.length + 1))),
      );
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  try {
    console.log(await signInLink());
    return await promise;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

async function pastedCallback(authorizeUrl) {
  console.log(authorizeUrl);
  console.error(
    "Sign in, then paste the full address the browser shows and press Enter (input is hidden):",
  );
  // Raw mode with a muted output: the code stays off the screen, and the tty's 1024-character line limit is off.
  const rl = createInterface({
    input: process.stdin,
    output: new Writable({ write: (_chunk, _encoding, done) => done() }),
    terminal: true,
  });
  try {
    const line = await new Promise((resolve, reject) => {
      rl.once("line", resolve);
      rl.once("close", () => reject(failure("cancelled")));
    });
    return new URL(line.trim()).searchParams;
  } finally {
    rl.close();
  }
}

/** The JSON-RPC result for `id`, from a JSON body or an SSE stream the server may leave open. */
async function resultOf(res, id) {
  const sse = res.headers.get("content-type")?.includes("text/event-stream");
  const find = (raw) => {
    const data = sse
      ? raw
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5))
          .join("\n")
      : raw;
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return undefined;
    }
    if (message?.id !== id || "method" in message) return undefined;
    if (message.error)
      throw failure(
        Number.isInteger(message.error.code)
          ? `rpc_${message.error.code}`
          : "rpc_error",
      );
    return message.result;
  };
  let text = "";
  for await (const chunk of res.body?.pipeThrough(new TextDecoderStream()) ??
    []) {
    text += chunk;
    if (!sse) continue;
    const events = text.split(/\r?\n\r?\n/);
    text = events.pop();
    for (const event of events) {
      const result = find(event);
      if (result !== undefined) return result;
    }
  }
  const result = find(text);
  if (result === undefined) throw failure("invalid_response");
  return result;
}

/** Not mcp/session.ts: that one ignores the protocol version in the initialize result and waits for an open SSE stream to end. */
function mcpClient(url) {
  const session = {};
  let lastId = 0;
  const post = async (token, message) => {
    const res = await fetch(url, {
      method: "POST",
      // The token goes to this URL and nowhere else.
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        ...session,
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    });
    if (res.ok) return res;
    await res.body?.cancel();
    throw failure(`http_${res.status}`);
  };
  const request = async (token, method, params) => {
    const id = ++lastId;
    const res = await post(token, { id, method, params });
    return { res, result: await resultOf(res, id) };
  };
  return {
    async initialize(token) {
      const { res, result } = await request(token, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "open-cowork-live-check", version: "1" },
      });
      if (typeof result?.protocolVersion !== "string")
        throw failure("invalid_response");
      session["mcp-protocol-version"] = result.protocolVersion;
      const sessionId = res.headers.get("mcp-session-id");
      if (sessionId) {
        session["mcp-session-id"] = sessionId;
        secrets.push(sessionId);
      }
      const notice = await post(token, { method: "notifications/initialized" });
      await notice.body?.cancel();
    },
    async toolNames(token) {
      const names = [];
      let cursor;
      for (let page = 0; page < MAX_PAGES; page++) {
        const { result } = await request(
          token,
          "tools/list",
          cursor ? { cursor } : {},
        );
        if (!Array.isArray(result?.tools)) throw failure("invalid_response");
        names.push(...result.tools.map((t) => t?.name));
        cursor = result.nextCursor;
        if (!cursor) return names;
      }
      throw failure("too_many_pages");
    },
  };
}

const sendRevoke = (provider, tokens) =>
  revokeAtProvider(provider, {
    access: tokens.accessToken,
    refresh: tokens.refreshToken,
    // Just issued, so revokeAtProvider never refreshes first.
    accessExpiresAt: null,
  });

/** Answers the revoke's HTTP status, or null when none came back, and records a revoke the vendor did not confirm. */
async function revoke(provider, tokens) {
  if (provider.revokeUrl === null) {
    grantMayRemain = true;
    return null;
  }
  const { status, confirmed } = await sendRevoke(provider, tokens);
  if (!confirmed) {
    grantMayRemain = true;
    revokeError =
      status === null || (status >= 200 && status < 300)
        ? "not_confirmed"
        : `http_${status}`;
  }
  return status;
}

/** What a member's refresh meets once the vendor ended the grant: only a `dead` code asks them to reconnect. */
async function replayAfterRevoke(provider, refreshToken) {
  const replay = await refresh(provider, refreshToken);
  if (!replay.ok) {
    // Not a clear refusal, so the vendor may have issued new tokens.
    if (!replay.dead) {
      grantMayRemain = true;
      revokeError = "refresh_not_dead";
    }
    // Wider than vendorFailure: an odd code is what this looks for, and every secret is known to `redact` by now.
    const error = /^[\w.-]{1,64}$/.test(replay.error)
      ? replay.error
      : "vendor_error";
    return { error, dead: replay.dead };
  }
  // The revoke left the grant alive, and this just used it.
  secrets.push(replay.tokens.accessToken, replay.tokens.refreshToken);
  grantMayRemain = true;
  revokeError = "still_live";
  return "still_live";
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: "string", default: "8765" },
      paste: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      register: { type: "boolean", default: false },
    },
  });
  const [id] = positionals;
  if (positionals.length !== 1 || !isProviderId(id))
    throw failure("unknown_provider");
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535)
    throw failure("invalid_port");
  const seed = PROVIDER_CATALOGUE[id];
  // Microsoft's endpoints hold a tenant placeholder and its URL is no MCP server.
  if (id === "microsoft") throw failure("unsupported_provider");
  if (seed.kind === "mcp_dcr" && !values.register)
    throw failure("register_required");
  if (seed.kind === "static" && values.register)
    throw failure("register_not_supported");
  // A dry run never calls the vendor, and a DCR provider has no link before it registers.
  if (values.register && values["dry-run"])
    throw failure("register_with_dry_run");

  const key = `UPSTREAM_${id.toUpperCase()}_CLIENT`;
  let provider = {
    ...seed,
    id,
    enabled: true,
    allowAutomationsDefault: false,
    dcrRegisteredAt: null,
    redirectUri: redirectUriFor(
      values.paste ? env("PUBLIC_URL") : `http://127.0.0.1:${port}`,
      id,
    ),
    client: null,
  };
  if (!values.register)
    provider.client = values["dry-run"]
      ? { id: "dry-run", secret: "dry-run" }
      : { id: env(`${key}_ID`), secret: env(`${key}_SECRET`) };
  const { redirectUri } = provider;
  const state = randomBytes(32).toString("base64url");
  const codeVerifier = provider.pkce
    ? oauth.generateRandomCodeVerifier()
    : null;
  const signInLink = async () => {
    if (values.register)
      provider = { ...provider, ...(await registerThrowaway(provider)) };
    const { client } = provider;
    secrets.push(client.id, client.secret, state, codeVerifier);
    const { href } = buildAuthorizeUrl(provider, {
      state,
      codeChallenge:
        codeVerifier && (await oauth.calculatePKCECodeChallenge(codeVerifier)),
      redirectUri,
    });
    step = "callback";
    return href;
  };
  if (values["dry-run"]) {
    console.log(await signInLink());
    return;
  }

  step = "callback";
  const params = values.paste
    ? await pastedCallback(await signInLink())
    : await loopbackCallback(port, redirectUri, signInLink);
  secrets.push(params.get("code"));
  const checked = validateCallback(provider, params, state);
  if (!checked.ok) throw vendorFailure(checked.error);

  step = "exchange";
  // Ctrl-C from here on skips the revoke below.
  process.once("SIGINT", () => {
    console.error(HINT);
    process.exit(130);
  });
  const now = new Date();
  const first = await exchangeCode(
    provider,
    { code: checked.code, codeVerifier, redirectUri },
    fetch,
    { now },
  ).catch((e) => {
    const [, code] = /^token exchange failed: (.*)$/s.exec(e.message) ?? [];
    // The sign-in was approved, so the vendor may hold a grant whatever the exchange answered.
    grantMayRemain = true;
    throw code === undefined ? e : vendorFailure(code);
  });
  secrets.push(first.accessToken, first.refreshToken);

  let current = first;
  let names;
  let afterRefresh = null;
  let revokeStatus;
  try {
    const mcp = mcpClient(provider.displayUrl);
    step = "initialize";
    await mcp.initialize(first.accessToken);
    step = "tools/list";
    names = await mcp.toolNames(first.accessToken);
    if (first.refreshToken !== null) {
      step = "refresh";
      const refreshed = await refresh(provider, first.refreshToken);
      if (!refreshed.ok) {
        grantMayRemain = true;
        throw vendorFailure(refreshed.error);
      }
      current = refreshed.tokens;
      secrets.push(current.accessToken, current.refreshToken);
      step = "tools/list after refresh";
      afterRefresh = (await mcp.toolNames(current.accessToken)).length;
    }
  } finally {
    // Also after a failure, so a failed check does not skip the revoke.
    revokeStatus = await revoke(provider, current);
  }
  const revoked = provider.revokeUrl !== null && revokeError === null;
  const refreshAfterRevoke =
    revoked && current.refreshToken !== null
      ? await replayAfterRevoke(provider, current.refreshToken)
      : null;
  // How the vendor answers for a token already gone: information only. After the replay, which has to see one revoke.
  const secondRevokeStatus = revoked
    ? (await sendRevoke(provider, current)).status
    : null;
  console.log(
    redact(
      JSON.stringify({
        id,
        granted_scopes: first.scopes,
        expires_in:
          first.accessExpiresAt && (first.accessExpiresAt - now) / 1000,
        refresh_token: first.refreshToken !== null,
        rotated: current.refreshToken !== first.refreshToken,
        account_id_present: first.account.id !== null,
        account_label_present: first.account.label !== null,
        tools: names.length,
        tool_names: names,
        after_refresh_tools: afterRefresh,
        revoke_status: revokeStatus,
        refresh_after_revoke: refreshAfterRevoke,
        second_revoke_status: secondRevokeStatus,
      }),
    ),
  );
  if (names.length === 0 || afterRefresh === 0) {
    step = names.length === 0 ? "tools/list" : "tools/list after refresh";
    throw failure("no_tools");
  }
}

try {
  await main();
} catch (e) {
  console.error(redact(`${step}: ${codeOf(e)}`));
  process.exitCode = 1;
}
if (revokeError !== null) {
  console.error(`revoke: ${revokeError}`);
  process.exitCode = 1;
}
if (grantMayRemain) console.error(HINT);
