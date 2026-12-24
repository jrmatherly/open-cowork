import type { ConnectionActionPayload } from "@open-cowork/contract";
import type { ServerDeps } from "../deps.js";
import { boundedLookup, helperCaller } from "../skills/private.js";
import {
  type McpConnectionItem,
  usableConnections,
} from "../upstream/connections-route.js";
import { isRecord, parsed } from "./helper-rpc.js";

function cardFor(c: McpConnectionItem): ConnectionActionPayload | undefined {
  if (c.credentialHealth === "ready") return undefined;
  const again = c.needsReconnect;
  const label = again ? "Reconnect" : "Connect";
  return {
    schemaVersion: "1",
    connectionId: c.id,
    connectionName: c.name,
    state: again ? "reauth_required" : "needs_connection",
    actor: "member",
    message: `${label} your ${c.name} account to use its tools.`,
    action: {
      type: again ? "reconnect" : "connect",
      label,
      surface: "openwork_your_connections",
    },
  };
}

async function find(
  deps: ServerDeps,
  bearer: string | undefined,
  query: string,
): Promise<ConnectionActionPayload | undefined> {
  const caller = await helperCaller(deps, bearer);
  if (caller?.kind !== "desktop") return undefined;
  // Every service's id is a word of its display name, so the id alone finds both.
  const asked = new Set(query.toLowerCase().split(/[^a-z0-9]+/));
  const hits = (await usableConnections(deps, caller)).filter((c) =>
    asked.has(c.id),
  );
  // The client draws no card for two services, so a connected one still counts as a match.
  return hits.length === 1 && hits[0] ? cardFor(hits[0]) : undefined;
}

/** What a `search_capabilities` call with `intent: "connect"` asks for; undefined for any other call. */
export function connectQuery(params: unknown): string | undefined {
  if (!isRecord(params) || params.name !== "search_capabilities")
    return undefined;
  const args = parsed(params.arguments);
  if (!args.ok || !isRecord(args.value)) return undefined;
  const { intent, query } = args.value;
  return intent === "connect" && typeof query === "string" ? query : undefined;
}

/** The desktop's connect card (D98), when `query` names one service the member may use. */
export async function connectCard(
  deps: ServerDeps,
  bearer: string | undefined,
  query: string | undefined,
): Promise<ConnectionActionPayload | undefined> {
  if (query === undefined) return undefined;
  return boundedLookup(deps, "connect card", undefined, () =>
    find(deps, bearer, query),
  );
}
