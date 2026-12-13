import { testConfig, testWorkspacesConfig } from "@open-cowork/core/testing";
import { describe, expect, test } from "vitest";
import type { ServerDeps } from "../deps.js";
import { probeActivity, tabOpen, workspaceActivity } from "./activity.js";
import type { WorkspaceRow } from "./service.js";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const tokens = { openworkToken: "client", hostToken: "host" };
const POD = "http://ws-0123456789.workspaces.svc.cluster.local:8787";

const V1_STATUS = async () => json({ enabled: false, chatRouting: false });

/** A pod whose routes answer as told (v1 unless `routes` says otherwise); records each request. */
function fakePod(
  runtime: () => Promise<Response>,
  sessions: () => Promise<Response>,
  routes: Record<string, () => Promise<Response>> = {},
) {
  const seen: { url: string; auth: string | null; host: string | null }[] = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    const h = new Headers(init?.headers);
    seen.push({
      url: String(url),
      auth: h.get("authorization"),
      host: h.get("x-openwork-host-token"),
    });
    const { pathname } = new URL(String(url));
    const answer =
      routes[pathname] ??
      {
        "/experimental/engine-v2-preview/status": V1_STATUS,
        "/runtime/activity": runtime,
        "/opencode/session": sessions,
      }[pathname];
    return answer ? answer() : json({}, 404);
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
        url: `${POD}/experimental/engine-v2-preview/status`,
        auth: "Bearer client",
        host: null,
      },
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

describe("probeActivity on a v2 pod", () => {
  const v2 = (
    verdict: string,
    sessions: () => Promise<Response>,
  ): Record<string, () => Promise<Response>> => ({
    "/experimental/engine-v2-preview/status": async () =>
      json({ enabled: true, chatRouting: true, running: true }),
    "/experimental/engine-v2-preview/activity": async () =>
      json({
        v1: { verdict: "idle", busySessions: 0, waitingRequests: 0 },
        v2: {
          verdict,
          busySessions: verdict === "busy" ? 1 : 0,
          waitingRequests: 0,
        },
      }),
    "/workspaces": async () => json({ items: [{ id: "w1" }], activeId: "w1" }),
    "/workspace/w1/opencode2/api/session": sessions,
  });

  test("v2 busy is busy", async () => {
    const { f } = fakePod(
      activity("idle", 3),
      newest(),
      v2("busy", async () => json([])),
    );
    expect(await probeActivity("0123456789", "workspaces", tokens, f)).toEqual({
      verdict: "busy",
      lastWork: null,
      tabs: null,
    });
  });

  test("a v1 engine still busy keeps a v2 pod busy", async () => {
    const routes = v2("idle", async () => json([]));
    routes["/experimental/engine-v2-preview/activity"] = async () =>
      json({ v1: { verdict: "busy" }, v2: { verdict: "idle" } });
    const { f } = fakePod(activity("idle"), newest(), routes);
    expect(
      (await probeActivity("0123456789", "workspaces", tokens, f)).verdict,
    ).toBe("busy");
  });

  test("v2 last work comes from the newest session, in each list shape the openwork proxy passes on", async () => {
    const row = [{ id: "s", time: { updated: 1_700_000_000_000 } }];
    for (const body of [row, { data: row }, { data: { items: row } }]) {
      const { f, seen } = fakePod(
        activity("idle"),
        newest(),
        v2("idle", async () => json(body)),
      );
      expect(
        await probeActivity("0123456789", "workspaces", tokens, f),
      ).toEqual({
        verdict: "idle",
        lastWork: 1_700_000_000_000,
        tabs: null,
      });
      expect(seen.map((r) => r.url)).toContain(
        `${POD}/workspace/w1/opencode2/api/session?limit=1`,
      );
      expect(seen.every((r) => r.auth === "Bearer client")).toBe(true);
    }
  });

  test("a busy v1 engine counts while v2 has no connection yet", async () => {
    const routes = v2("idle", async () => json([]));
    routes["/experimental/engine-v2-preview/activity"] = async () =>
      json({ v1: { verdict: "busy" }, v2: null });
    const { f } = fakePod(activity("idle"), newest(), routes);
    expect(
      (await probeActivity("0123456789", "workspaces", tokens, f)).verdict,
    ).toBe("busy");
  });

  test("v2 idle with a failed session read is unknown", async () => {
    const { f } = fakePod(activity("idle"), newest(), v2("idle", down));
    expect(await probeActivity("0123456789", "workspaces", tokens, f)).toEqual({
      verdict: "unknown",
      lastWork: null,
      tabs: null,
    });
  });

  test("a failed engine read is never idle", async () => {
    const { f } = fakePod(activity("idle", 1), newest(5), {
      "/experimental/engine-v2-preview/status": down,
    });
    expect(await probeActivity("0123456789", "workspaces", tokens, f)).toEqual({
      verdict: "unknown",
      lastWork: 5,
      tabs: 1,
    });
  });

  test("with no tab count a tab counts as open", () => {
    expect(tabOpen({ verdict: "idle", lastWork: null, tabs: null })).toBe(true);
    expect(tabOpen({ verdict: "idle", lastWork: null, tabs: 0 })).toBe(false);
    expect(tabOpen({ verdict: "idle", lastWork: null, tabs: 2 })).toBe(true);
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
