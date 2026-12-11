import { z } from "zod";
import type { ServerDeps } from "../deps.js";
import { podOrigin } from "./render.js";
import {
  openWorkspaceTokens,
  PROBE_TIMEOUT_MS,
  type WorkspaceRow,
} from "./service.js";

/** What a pod says about its use. `unknown`: a read failed and nothing was busy. */
export type Activity = {
  verdict: "busy" | "idle" | "unknown";
  /** The newest session's `time.updated` (epoch ms); null with no session or a failed read. */
  lastWork: number | null;
  /** UI tabs holding an event stream. */
  tabs: number;
};

export const UNKNOWN: Activity = {
  verdict: "unknown",
  lastWork: null,
  tabs: 0,
};

const runtimeActivity = z.object({
  verdict: z.enum(["idle", "busy", "unknown"]),
  connectedClients: z.number().int().nonnegative(),
});
const newestSession = z.array(
  z.object({ time: z.object({ updated: z.number() }) }),
);

async function getJson<T>(
  url: string,
  headers: Record<string, string>,
  schema: z.ZodType<T>,
  fetchFn: typeof fetch,
): Promise<T | undefined> {
  try {
    const res = await fetchFn(url, {
      headers,
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (res.status !== 200) {
      await res.body?.cancel();
      return undefined;
    }
    const parsed = schema.safeParse(await res.json());
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Asks the pod's openwork-server whether anything is busy, and OpenCode when a session last moved. */
export async function probeActivity(
  slug: string,
  namespace: string,
  tokens: { openworkToken: string; hostToken: string },
  fetchFn: typeof fetch,
): Promise<Activity> {
  const origin = podOrigin(slug, namespace);
  const [runtime, sessions] = await Promise.all([
    getJson(
      `${origin}/runtime/activity`,
      { "x-openwork-host-token": tokens.hostToken },
      runtimeActivity,
      fetchFn,
    ),
    getJson(
      `${origin}/opencode/session?limit=1`,
      { authorization: `Bearer ${tokens.openworkToken}` },
      newestSession,
      fetchFn,
    ),
  ]);
  let verdict = runtime?.verdict ?? "unknown";
  if (verdict === "idle" && sessions === undefined) verdict = "unknown";
  return {
    verdict,
    lastWork: sessions?.[0]?.time.updated ?? null,
    tabs: runtime?.connectedClients ?? 0,
  };
}

export async function workspaceActivity(
  deps: ServerDeps,
  row: WorkspaceRow,
): Promise<Activity> {
  const ws = deps.config.workspaces;
  if (ws === undefined) return UNKNOWN;
  return openWorkspaceTokens(deps.config, row).then(
    (tokens) =>
      probeActivity(row.slug, ws.namespace, tokens, deps.fetch ?? fetch),
    () => UNKNOWN,
  );
}
