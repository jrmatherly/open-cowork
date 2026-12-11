import { testConfig, testWorkspacesConfig } from "@open-cowork/core/testing";
import { describe, expect, test } from "vitest";
import type { ServerDeps } from "../deps.js";
import { probeActivity, workspaceActivity } from "./activity.js";
import type { WorkspaceRow } from "./service.js";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const tokens = { openworkToken: "client", hostToken: "host" };
const POD = "http://ws-0123456789.workspaces.svc.cluster.local:8787";

/** A pod whose two routes answer as told; records each request. */
function fakePod(
  runtime: () => Promise<Response>,
  sessions: () => Promise<Response>,
) {
  const seen: { url: string; auth: string | null; host: string | null }[] = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    const h = new Headers(init?.headers);
    seen.push({
      url: String(url),
      auth: h.get("authorization"),
      host: h.get("x-openwork-host-token"),
    });
    return new URL(String(url)).pathname === "/runtime/activity"
      ? runtime()
      : sessions();
  }) as typeof fetch;
  return { f, seen };
}

const activity =
  (verdict: string, connectedClients = 0) =>
  async () =>
    json({
      ok: true,
      verdict,
      busySessions: verdict === "busy" ? 1 : 0,
      waitingRequests: 0,
      connectedClients,
      workspaces: 1,
    });
const newest = (updated?: number) => async () =>
  json(updated === undefined ? [] : [{ id: "s", time: { updated } }]);
const down = async () => json({}, 503);

describe("probeActivity", () => {
  test("reads runtime activity with the host token and the newest session with the client token", async () => {
    const { f, seen } = fakePod(activity("idle"), newest());
    await probeActivity("0123456789", "workspaces", tokens, f);
    expect(seen.sort((a, b) => a.url.localeCompare(b.url))).toEqual([
      {
        url: `${POD}/opencode/session?limit=1`,
        auth: "Bearer client",
        host: null,
      },
      { url: `${POD}/runtime/activity`, auth: null, host: "host" },
    ]);
  });

  test("the verdict, the newest session's time.updated and the tab count", async () => {
    const { f } = fakePod(activity("busy", 2), newest(1_700_000_000_000));
    expect(await probeActivity("0123456789", "workspaces", tokens, f)).toEqual({
      verdict: "busy",
      lastWork: 1_700_000_000_000,
      tabs: 2,
    });
  });

  test("no session is no last work", async () => {
    const { f } = fakePod(activity("idle"), newest());
    expect(await probeActivity("0123456789", "workspaces", tokens, f)).toEqual({
      verdict: "idle",
      lastWork: null,
      tabs: 0,
    });
  });

  test("unknown when either read fails or is malformed", async () => {
    const bad = [
      async () => json({}, 401),
      async () => new Response("not json"),
      async () => {
        throw new TypeError("fetch failed");
      },
    ];
    for (const runtime of [
      ...bad,
      activity("unknown"),
      async () => json({ verdict: "idle" }),
      async () => json({ verdict: "idle", connectedClients: "1" }),
    ]) {
      const { f } = fakePod(runtime, newest(5));
      expect(
        await probeActivity("0123456789", "workspaces", tokens, f),
      ).toEqual({ verdict: "unknown", lastWork: 5, tabs: 0 });
    }
    for (const sessions of [
      ...bad,
      async () => json({}),
      async () => json([{ time: {} }]),
    ]) {
      const { f } = fakePod(activity("idle", 1), sessions);
      expect(
        await probeActivity("0123456789", "workspaces", tokens, f),
      ).toEqual({ verdict: "unknown", lastWork: null, tabs: 1 });
    }
  });

  test("a busy verdict stands when the session read fails", async () => {
    const { f } = fakePod(activity("busy"), down);
    expect(
      (await probeActivity("0123456789", "workspaces", tokens, f)).verdict,
    ).toBe("busy");
  });
});

describe("workspaceActivity", () => {
  // A row whose tokens cannot be unsealed: none was ever stored.
  const row = {
    user_id: "u",
    slug: "0123456789",
    token_key_id: null,
    openwork_token_enc: null,
    openwork_token_nonce: null,
    host_token_enc: null,
    host_token_nonce: null,
  } as unknown as WorkspaceRow;

  test("a token that will not unseal skips the probe: unknown", async () => {
    const { f, seen } = fakePod(activity("busy"), newest(5));
    const deps = {
      config: { ...testConfig, workspaces: testWorkspacesConfig },
      fetch: f,
    } as unknown as ServerDeps;
    expect(await workspaceActivity(deps, row)).toEqual({
      verdict: "unknown",
      lastWork: null,
      tabs: 0,
    });
    expect(seen).toEqual([]);
  });
});
