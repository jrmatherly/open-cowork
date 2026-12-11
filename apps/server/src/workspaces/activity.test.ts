import { testConfig, testWorkspacesConfig } from "@open-cowork/core/testing";
import { describe, expect, test } from "vitest";
import type { ServerDeps } from "../deps.js";
import { envoyActivity, probeActivity, workspaceActivity } from "./activity.js";
import type { WorkspaceRow } from "./service.js";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** A fetch that answers `answer` and records each request. */
function fakeFetch(answer: () => Promise<Response>) {
  const seen: { url: string; auth: string | null }[] = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    seen.push({
      url: String(url),
      auth: new Headers(init?.headers).get("authorization"),
    });
    return answer();
  }) as typeof fetch;
  return { f, seen };
}

describe("probeActivity", () => {
  test("asks the pod's session status with the openwork token", async () => {
    const { f, seen } = fakeFetch(async () => json({}));
    await probeActivity("0123456789", "workspaces", "tok", f);
    expect(seen).toEqual([
      {
        url: "http://ws-0123456789.workspaces.svc.cluster.local:8787/opencode/session/status",
        auth: "Bearer tok",
      },
    ]);
  });

  test("busy when any session is not idle", async () => {
    const { f } = fakeFetch(async () =>
      json({ a: { type: "idle" }, b: { type: "busy" } }),
    );
    expect(await probeActivity("0123456789", "workspaces", "t", f)).toBe(
      "busy",
    );
  });

  test("idle when every session is idle, or there are none", async () => {
    for (const body of [{ a: { type: "idle" } }, {}]) {
      const { f } = fakeFetch(async () => json(body));
      expect(await probeActivity("0123456789", "workspaces", "t", f)).toBe(
        "idle",
      );
    }
  });

  test("unknown on a non-200, a bad body or a failed fetch", async () => {
    for (const answer of [
      async () => json({}, 401),
      async () => json([]),
      async () => new Response("not json"),
      async () => {
        throw new TypeError("fetch failed");
      },
    ]) {
      const { f } = fakeFetch(answer);
      expect(await probeActivity("0123456789", "workspaces", "t", f)).toBe(
        "unknown",
      );
    }
  });
});

describe("envoyActivity", () => {
  const vector = (value?: string) =>
    json({
      status: "success",
      data: {
        resultType: "vector",
        result: value === undefined ? [] : [{ metric: {}, value: [1, value] }],
      },
    });

  test("unknown without a Prometheus URL", async () => {
    const { f, seen } = fakeFetch(async () => vector("3"));
    expect(await envoyActivity(undefined, "0123456789", "workspaces", f)).toBe(
      "unknown",
    );
    expect(seen).toEqual([]);
  });

  test("queries the route's upstream requests over 5 minutes", async () => {
    const { f, seen } = fakeFetch(async () => vector("0"));
    await envoyActivity(
      "http://prom.test:9090/",
      "0123456789",
      "workspaces",
      f,
    );
    const url = new URL(seen[0]?.url ?? "");
    expect(`${url.origin}${url.pathname}`).toBe(
      "http://prom.test:9090/api/v1/query",
    );
    expect(url.searchParams.get("query")).toBe(
      'sum(increase(envoy_cluster_upstream_rq_total{envoy_cluster_name=~"httproute/workspaces/ws-0123456789/.*"}[5m]))',
    );
  });

  test("busy above 0, idle at 0", async () => {
    for (const [value, want] of [
      ["2.5", "busy"],
      ["0", "idle"],
    ] as const) {
      const { f } = fakeFetch(async () => vector(value));
      expect(
        await envoyActivity("http://p", "0123456789", "workspaces", f),
      ).toBe(want);
    }
  });

  test("unknown with no series, a non-200 or a failed fetch", async () => {
    for (const answer of [
      async () => vector(),
      async () => vector("NaN"),
      async () => json({ status: "error" }, 400),
      async () => {
        throw new TypeError("fetch failed");
      },
    ]) {
      const { f } = fakeFetch(answer);
      expect(
        await envoyActivity("http://p", "0123456789", "workspaces", f),
      ).toBe("unknown");
    }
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
  const depsWith = (f: typeof fetch, prometheusUrl?: string) =>
    ({
      config: {
        ...testConfig,
        workspaces: { ...testWorkspacesConfig, prometheusUrl },
      },
      fetch: f,
    }) as unknown as ServerDeps;

  test("a token that will not unseal skips the probe: unknown, or Envoy's answer", async () => {
    const quiet = fakeFetch(async () => json({}));
    expect(await workspaceActivity(depsWith(quiet.f), row)).toBe("unknown");
    expect(quiet.seen).toEqual([]);
    const prom = fakeFetch(async () =>
      json({ status: "success", data: { result: [{ value: [1, "3"] }] } }),
    );
    expect(await workspaceActivity(depsWith(prom.f, "http://p"), row)).toBe(
      "busy",
    );
    expect(prom.seen.map((s) => new URL(s.url).host)).toEqual(["p"]);
  });
});
