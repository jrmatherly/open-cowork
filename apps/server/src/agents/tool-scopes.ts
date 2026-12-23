import type { Db } from "@open-cowork/core";
import { BLOCK_BACKEND_SCOPE, NAME } from "../mcp/cedar/compile.js";
import { UUID } from "./agent-row.js";

const PREFIX = "automation:";
// The MCP spec's tool name limit; the policy schema allows the same.
const TOOL_MAX = 128;
const NEVER = "Never: ";

/** `ask` acts as a block: `opencode run` rejects every ask, in a chat too. */
export const refuses = (access: unknown) =>
  access === "block" || access === "ask";
const entries = (o: unknown): [string, unknown][] =>
  typeof o === "object" && o !== null ? Object.entries(o) : [];

/**
 * D47: the scopes that carry an agent's tool policy on the token of its turns
 * (`automation:<agentId>`) and routines (`automation:<routineId>`). A blocked
 * tool is its bare `<backend>_<tool>` name, a blocked backend is
 * `block-backend:<backend>`. Only names under `backends` that pass the grant
 * name rule count, since the scope claim is space-joined and every row scope
 * has a `:`.
 */
export async function agentBlockScopes(
  db: Db,
  clientId: string,
  // A getter is read only once an agent is found, so introspection of other automation tokens skips the query.
  backends: string[] | (() => Promise<string[]>),
): Promise<string[]> {
  const id = clientId.slice(PREFIX.length);
  if (!clientId.startsWith(PREFIX) || !UUID.test(id)) return [];
  const agent = await db.kysely
    .selectFrom("app.personal_agents")
    .select(["tool_policy", "brief"])
    .where((eb) =>
      eb.or([
        eb("id", "=", id),
        eb(
          "id",
          "=",
          eb
            .selectFrom("app.automations")
            .select("agent_id")
            .where("id", "=", id),
        ),
      ]),
    )
    .executeTakeFirst();
  if (agent === undefined) return [];
  const known = (
    typeof backends === "function" ? await backends() : backends
  ).filter((b) => NAME.test(b));
  const policy = agent.tool_policy as {
    connections?: unknown;
    tools?: unknown;
  };
  const out = new Set<string>();
  for (const [b, access] of entries(policy.connections))
    if (known.includes(b) && refuses(access))
      out.add(`${BLOCK_BACKEND_SCOPE}${b}`);
  for (const [b, tools] of entries(policy.tools)) {
    if (!known.includes(b)) continue;
    for (const [t, access] of entries(tools))
      if (refuses(access) && NAME.test(t) && t.length <= TOOL_MAX)
        out.add(`${b}_${t}`);
  }
  // B7: the brief's `Never: <app>[ <action>]; ...` line, as the create route writes it.
  for (const line of agent.brief.split("\n")) {
    if (!line.startsWith(NEVER)) continue;
    for (const entry of line.slice(NEVER.length).split(";")) {
      const app = entry.trim().split(/\s+/)[0]?.toLowerCase();
      for (const b of known)
        if (b.toLowerCase() === app) out.add(`${BLOCK_BACKEND_SCOPE}${b}`);
    }
  }
  return [...out].sort();
}
