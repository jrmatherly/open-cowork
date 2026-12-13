import type { ServerDeps } from "../deps.js";

/** How long past expiry a device code, handoff grant or session is kept. */
export const SWEEP_GRACE_MS = 24 * 60 * 60_000;

/**
 * Deletes device codes, handoff grants and sessions that expired more than a
 * day ago. A grant is spent before it expires, so expiry alone covers used ones too.
 */
export async function sweepExpired(
  deps: Pick<ServerDeps, "db" | "now">,
): Promise<void> {
  const cutoff = new Date(deps.now() - SWEEP_GRACE_MS);
  await deps.db.kysely
    .deleteFrom("app.device_codes")
    .where("expires_at", "<", cutoff)
    .execute();
  await deps.db.kysely
    .deleteFrom("app.handoff_grants")
    .where("expires_at", "<", cutoff)
    .execute();
  await deps.db.kysely
    .deleteFrom("app.sessions_desktop")
    .where("expires_at", "<", cutoff)
    .execute();
}
