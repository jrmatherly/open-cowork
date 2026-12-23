import type { Db } from "@open-cowork/core";
import type { AgentRow, ToolPolicy } from "./view.js";

export const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Raw = Omit<AgentRow, "monthly_budget_micros" | "tool_policy"> & {
  monthly_budget_micros: string | number | null;
  tool_policy: unknown;
};

// PostgreSQL returns bigint as a string.
export const rowOf = (r: Raw): AgentRow => ({
  ...r,
  tool_policy: r.tool_policy as ToolPolicy,
  monthly_budget_micros:
    r.monthly_budget_micros === null ? null : Number(r.monthly_budget_micros),
});

export const AGENT_COLUMNS = [
  "id",
  "org_id",
  "user_id",
  "name",
  "brief",
  "tool_policy",
  "skills_off",
  "monthly_budget_micros",
  "archived_at",
  "created_at",
  "updated_at",
] as const;

/** Any owner's agent by id, with no check of who asks; undefined for an id that is not a UUID. */
export async function agentById(
  db: Db,
  id: string,
): Promise<AgentRow | undefined> {
  // PostgreSQL answers a non-UUID in a uuid comparison with 22P02, which would be a 500.
  if (!UUID.test(id)) return undefined;
  const r = await db.kysely
    .selectFrom("app.personal_agents")
    .select(AGENT_COLUMNS)
    .where("id", "=", id)
    .executeTakeFirst();
  return r && rowOf(r);
}
