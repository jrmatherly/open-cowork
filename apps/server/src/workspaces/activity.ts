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
  /** UI tabs holding an event stream; null when the engine (v2) gives no count. */
  tabs: number | null;
};

/** With no count, a tab may be open. */
export const tabOpen = (a: Activity) => a.tabs === null || a.tabs > 0;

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
const engineStatus = z.object({ chatRouting: z.boolean() });
const engineVerdict = z.object({
  verdict: z.enum(["idle", "busy", "unknown"]),
});
const v2Activity = z.object({
  v1: engineVerdict.optional(),
  // null while the v2 engine has no connection yet.
  v2: engineVerdict.nullable(),
});
export const activeWorkspace = z.object({ activeId: z.string().min(1) });
// The openwork proxy passes the engine's list through in any of these shapes (server.ts:1844-1845 @ v0.18.82).
const v2Sessions = z
  .union([
    newestSession,
    z.object({ data: newestSession }),
    z.object({ data: z.object({ items: newestSession }) }),
  ])
  .transform((v) =>
    Array.isArray(v) ? v : Array.isArray(v.data) ? v.data : v.data.items,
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

/** Asks the pod's openwork-server whether anything is busy, and the engine when a session last moved. */
export async function probeActivity(
  slug: string,
  namespace: string,
  tokens: { openworkToken: string; hostToken: string },
  fetchFn: typeof fetch,
): Promise<Activity> {
  const origin = podOrigin(slug, namespace);
  const client = { authorization: `Bearer ${tokens.openworkToken}` };
  const read = <T>(
    path: string,
    schema: z.ZodType<T>,
    headers: Record<string, string> = client,
  ) => getJson(`${origin}${path}`, headers, schema, fetchFn);
  const status = await read(
    "/experimental/engine-v2-preview/status",
    engineStatus,
  );
  if (status?.chatRouting) {
    const [activity, sessions] = await Promise.all([
      read("/experimental/engine-v2-preview/activity", v2Activity),
      read("/workspaces", activeWorkspace).then((w) =>
        w === undefined
          ? undefined
          : read(
              `/workspace/${encodeURIComponent(w.activeId)}/opencode2/api/session?limit=1`,
              v2Sessions,
            ),
      ),
    ]);
    // A v1 session from before chat moved to v2 may still be running.
    const verdict =
      activity?.v1?.verdict === "busy" ? "busy" : activity?.v2?.verdict;
    return judged(verdict, sessions, null, sessions !== undefined);
  }
  const [runtime, sessions] = await Promise.all([
    read("/runtime/activity", runtimeActivity, {
      "x-openwork-host-token": tokens.hostToken,
    }),
    read("/opencode/session?limit=1", newestSession),
  ]);
  return judged(
    runtime?.verdict,
    sessions,
    runtime?.connectedClients ?? 0,
    // Unread, the engine may be v2, whose work the v1 reads cannot see.
    status !== undefined && sessions !== undefined,
  );
}

/** Idle only when every read behind the verdict worked. */
function judged(
  verdict: Activity["verdict"] | undefined,
  sessions: { time: { updated: number } }[] | undefined,
  tabs: number | null,
  allRead: boolean,
): Activity {
  const v = verdict ?? "unknown";
  return {
    verdict: v === "idle" && !allRead ? "unknown" : v,
    lastWork: sessions?.[0]?.time.updated ?? null,
    tabs,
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
