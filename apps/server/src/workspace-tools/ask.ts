import {
  desktopManagedConfig,
  getValidPublished,
  OCW_DESKTOP_MCP_ID,
} from "@open-cowork/core";
import type { ServerDeps } from "../deps.js";
import type { MemberToolCaller } from "../member-tools/mcp.js";

const MAX_SESSIONS = 10_000;
// shortcut: in memory, per replica; a restart or a second replica refuses the write tools until the desktop's next desktop-config read (about a minute). Move to a session column before running two replicas.
const applied = new Map<string, string>();

/** T7(b): the full hash a desktop session last echoed; `null` forgets it. */
export function recordAppliedConfig(
  sessionId: string,
  hash: string | null,
): void {
  if (hash === null) {
    applied.delete(sessionId);
    return;
  }
  if (applied.size >= MAX_SESSIONS && !applied.has(sessionId)) applied.clear();
  applied.set(sessionId, hash);
}

/** T7: the config we send asks for `tool`, and the calling desktop session applied it. */
export async function askInForce(
  deps: Pick<ServerDeps, "db" | "config">,
  caller: MemberToolCaller,
  tool: string,
): Promise<"ok" | "no_rule" | "not_applied"> {
  const row = await getValidPublished(deps.db, deps.config.org.id, {
    origin: deps.config.publicUrl,
  });
  const managed = row?.config
    ? desktopManagedConfig(row.config, row.version)
    : undefined;
  const actions = new Set([
    `${OCW_DESKTOP_MCP_ID}_member-tools_${tool}`,
    `${OCW_DESKTOP_MCP_ID}_member-tools_*`,
    `${OCW_DESKTOP_MCP_ID}_*`,
  ]);
  const asked = managed?.config.permissions?.some(
    (r) => r.effect === "ask" && r.resource === "*" && actions.has(r.action),
  );
  if (managed === undefined || asked !== true) return "no_rule";
  return caller.subjectRef !== null &&
    applied.get(caller.subjectRef) === managed.hash
    ? "ok"
    : "not_applied";
}
