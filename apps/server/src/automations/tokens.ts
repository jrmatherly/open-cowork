import type { Db } from "@open-cowork/core";
import { type MintedToken, mintWorkloadToken } from "../mcp/tokens.js";
import type { AutomationRow } from "./schema.js";

/** A fresh 72 h token for the automation's pod; earlier tokens are bounded at its first use, not here. Stores its id on the row. */
export async function mintAutomationToken(
  db: Db,
  a: AutomationRow,
  now = new Date(),
): Promise<MintedToken> {
  const t = await mintWorkloadToken(
    db,
    { kind: "automation", userId: a.user_id, automationId: a.id },
    now,
  );
  await db.kysely
    .updateTable("app.automations")
    .set({ mcp_token_id: t.tokenId })
    .where("id", "=", a.id)
    .execute();
  return t;
}
