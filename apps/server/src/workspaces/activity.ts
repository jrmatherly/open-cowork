import type { ServerDeps } from "../deps.js";
import { statusUrl, workspaceName } from "./render.js";
import {
  openWorkspaceTokens,
  PROBE_TIMEOUT_MS,
  type WorkspaceRow,
} from "./service.js";

export type Activity = "busy" | "idle" | "unknown";

/** Asks the pod's OpenCode whether any session is working. */
export async function probeActivity(
  slug: string,
  namespace: string,
  openworkToken: string,
  fetchFn: typeof fetch,
): Promise<Activity> {
  try {
    const res = await fetchFn(statusUrl(slug, namespace), {
      headers: { authorization: `Bearer ${openworkToken}` },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (res.status !== 200) {
      await res.body?.cancel();
      return "unknown";
    }
    const body: unknown = await res.json();
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return "unknown";
    }
    return Object.values(body).every(
      (v) => (v as { type?: unknown } | null)?.type === "idle",
    )
      ? "idle"
      : "busy";
  } catch {
    return "unknown";
  }
}

/** Requests Envoy sent to the workspace's route in the last 5 minutes, from Prometheus. */
export async function envoyActivity(
  promUrl: string | undefined,
  slug: string,
  namespace: string,
  fetchFn: typeof fetch,
): Promise<Activity> {
  if (promUrl === undefined) return "unknown";
  const query = `sum(increase(envoy_cluster_upstream_rq_total{envoy_cluster_name=~"httproute/${namespace}/${workspaceName(slug)}/.*"}[5m]))`;
  try {
    const res = await fetchFn(
      `${promUrl.replace(/\/$/, "")}/api/v1/query?query=${encodeURIComponent(query)}`,
      { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) },
    );
    if (res.status !== 200) {
      await res.body?.cancel();
      return "unknown";
    }
    const body = (await res.json()) as {
      status?: string;
      data?: { result?: { value?: [unknown, string] }[] };
    };
    // No series is not zero: the metric or its name may be missing.
    const n = Number(body.data?.result?.[0]?.value?.[1]);
    if (body.status !== "success" || !Number.isFinite(n)) return "unknown";
    return n > 0 ? "busy" : "idle";
  } catch {
    return "unknown";
  }
}

/** The probe, then Envoy's request count when the probe cannot tell. */
export async function workspaceActivity(
  deps: ServerDeps,
  row: WorkspaceRow,
): Promise<Activity> {
  const ws = deps.config.workspaces;
  if (ws === undefined) return "unknown";
  const fetchFn = deps.fetch ?? fetch;
  const probed = await openWorkspaceTokens(deps.config, row).then(
    ({ openworkToken }) =>
      probeActivity(row.slug, ws.namespace, openworkToken, fetchFn),
    (): Activity => "unknown",
  );
  return probed !== "unknown"
    ? probed
    : envoyActivity(ws.prometheusUrl, row.slug, ws.namespace, fetchFn);
}
