import { appendAudit, type Db, withTx } from "@open-cowork/core";
import type { ServerDeps } from "../deps.js";
import { sweepExpired } from "../desktop/sweep.js";
import { endAccess } from "./access.js";
import { PocketIdError, type PocketUser } from "./pocket-id.js";

export type SyncResult =
  | { ok: true; users: number; ended: string[] }
  | { ok: false; reason: "fetch_failed" | "implausible" };

const FIRST_RUN_MS = 10_000;

/** Ids of active users in `group`, sorted. */
async function activeMembers(
  k: Db["kysely"],
  group: string,
): Promise<string[]> {
  const rows = await k
    .selectFrom("app.users")
    .innerJoin("app.user_groups", "app.user_groups.user_id", "app.users.id")
    .select("app.users.id")
    .where("app.users.status", "=", "active")
    .where("app.user_groups.group_name", "=", group)
    .orderBy("app.users.id")
    .execute();
  return rows.map((r) => r.id);
}

type Ended = { id: string; reason: "removed" | "disabled" | "not_member" };

function reasonOf(status: string): Ended["reason"] {
  return status === "removed" || status === "disabled" ? status : "not_member";
}

/**
 * Non-members who still hold a live desktop session, MCP token, (with models on)
 * model key or (with agents on) share of an agent, so a run whose revocation
 * failed is finished by the next one.
 */
async function unrevokedNonMembers(deps: ServerDeps): Promise<Ended[]> {
  const { usersGroup } = deps.config.pocketId;
  const rows = await deps.db.kysely
    .selectFrom("app.users as u")
    .select(["u.id", "u.status"])
    .where((eb) =>
      eb.and([
        eb.or([
          eb("u.status", "!=", "active"),
          eb.not(
            eb.exists(
              eb
                .selectFrom("app.user_groups as g")
                .select("g.user_id")
                .whereRef("g.user_id", "=", "u.id")
                .where("g.group_name", "=", usersGroup),
            ),
          ),
        ]),
        eb.or([
          eb.exists(
            eb
              .selectFrom("app.sessions_desktop as s")
              .select("s.user_id")
              .whereRef("s.user_id", "=", "u.id")
              .where("s.revoked_at", "is", null),
          ),
          eb.exists(
            eb
              .selectFrom("app.mcp_tokens as m")
              .select("m.user_id")
              .whereRef("m.user_id", "=", "u.id")
              .where("m.revoked_at", "is", null),
          ),
          // Without models nothing could revoke the key, so every run would end them again.
          ...(deps.models !== undefined
            ? [
                eb.exists(
                  eb
                    .selectFrom("app.llm_keys as l")
                    .select("l.user_id")
                    .whereRef("l.user_id", "=", "u.id")
                    .where("l.status", "<>", "revoked"),
                ),
              ]
            : []),
          // The same for shares without agents.
          ...(deps.agents !== undefined
            ? [
                eb.exists(
                  eb
                    .selectFrom("app.agent_shares as a")
                    .select("a.user_id")
                    .whereRef("a.user_id", "=", "u.id")
                    .where("a.removed_at", "is", null),
                ),
              ]
            : []),
        ]),
      ]),
    )
    .orderBy("u.id")
    .execute();
  return rows.map((r) => ({ id: r.id, reason: reasonOf(r.status) }));
}

async function failed(
  deps: ServerDeps,
  reason: "fetch_failed" | "implausible",
  after: { error: unknown },
): Promise<SyncResult> {
  const line = await withTx(deps.db, (t) =>
    appendAudit(t, {
      actorSub: null,
      actorKind: "system",
      action: "identity.sync",
      after,
      result: "error",
    }),
  );
  deps.log(line);
  return { ok: false, reason };
}

/**
 * Brings users, groups and memberships in line with Pocket ID, then ends the
 * access of everyone who stopped being a member, and only then asks the vendors
 * to revoke. A failed or implausible listing changes nothing.
 */
export async function syncDirectory(deps: ServerDeps): Promise<SyncResult> {
  const { db, config } = deps;
  const { usersGroup, adminsGroup } = config.pocketId;
  const now = new Date(deps.now());
  let pocket: PocketUser[];
  try {
    // A copy: users found by getUser are pushed onto it, not onto the caller's array.
    pocket = [...(await deps.pocketId.listUsers())];
  } catch (e) {
    // Never the message: it can carry URLs or upstream text.
    const error =
      e instanceof PocketIdError
        ? { error: e.status, ...(e.code !== undefined && { code: e.code }) }
        : { error: "unknown", name: e instanceof Error ? e.name : typeof e };
    return failed(deps, "fetch_failed", error);
  }
  const has = (u: PocketUser, group: string) =>
    u.groups.some((g) => g.name === group);

  // An empty members group most likely means a broken listing, not a mass exit.
  if (
    !pocket.some((u) => has(u, usersGroup)) &&
    (await activeMembers(db.kysely, usersGroup)).length > 0
  ) {
    return failed(deps, "implausible", { error: "implausible" });
  }

  // Offset paging can skip a user when another is deleted mid-listing, so a
  // user is removed only once Pocket ID answers 404 for them.
  let missing = db.kysely
    .selectFrom("app.users")
    .select("id")
    .where("status", "!=", "removed");
  if (pocket.length > 0)
    missing = missing.where(
      "id",
      "not in",
      pocket.map((u) => u.id),
    );
  const confirmed: string[] = [];
  const unconfirmed: string[] = [];
  let found = 0;
  // One at a time: a burst after a bulk delete could trip Pocket ID's limits.
  for (const { id } of await missing.execute()) {
    try {
      pocket.push(await deps.pocketId.getUser(id));
      found++;
    } catch (e) {
      if (e instanceof PocketIdError && e.status === 404) confirmed.push(id);
      else unconfirmed.push(id);
    }
  }
  const keptAbsent = found + unconfirmed.length;
  if (keptAbsent > 0) {
    deps.log(
      `warn: identity.sync kept ${keptAbsent} absent users: ${found} still in Pocket ID, ${unconfirmed.length} lookups failed`,
    );
  }

  const groups = new Map<string, PocketUser["groups"][number]>();
  for (const u of pocket) for (const g of u.groups) groups.set(g.name, g);

  const { line, ended, synced } = await withTx(db, async (t) => {
    const before = await activeMembers(t, usersGroup);

    if (groups.size > 0) {
      // A group renamed in Pocket ID keeps its id: drop the old row to free it,
      // even for a holder whose lookup failed (they regain it next sync).
      await t
        .deleteFrom("app.groups")
        .where(
          "pocket_id",
          "in",
          [...groups.values()].map((g) => g.id),
        )
        .where((eb) =>
          eb.not(
            eb.or(
              [...groups.values()].map((g) =>
                eb.and([eb("pocket_id", "=", g.id), eb("name", "=", g.name)]),
              ),
            ),
          ),
        )
        .execute();
      await t
        .insertInto("app.groups")
        .values(
          [...groups.values()].map((g) => ({
            name: g.name,
            pocket_id: g.id,
            friendly_name: g.friendlyName,
            synced_at: now,
          })),
        )
        .onConflict((oc) =>
          oc.column("name").doUpdateSet((eb) => ({
            pocket_id: eb.ref("excluded.pocket_id"),
            friendly_name: eb.ref("excluded.friendly_name"),
            synced_at: now,
          })),
        )
        .execute();
    }
    let stale = t.deleteFrom("app.groups");
    if (groups.size > 0)
      stale = stale.where("name", "not in", [...groups.keys()]);
    // Keep the groups of users whose lookup failed: the listing may just have missed them.
    if (unconfirmed.length > 0)
      stale = stale.where(
        "name",
        "not in",
        t
          .selectFrom("app.user_groups")
          .select("group_name")
          .where("user_id", "in", unconfirmed),
      );
    await stale.execute();

    const known = new Set(
      (await t.selectFrom("app.users").select("id").execute()).map((r) => r.id),
    );
    let synced = 0;
    let skippedNoEmail = 0;
    for (const u of pocket) {
      if (!known.has(u.id) && !has(u, usersGroup)) continue;
      if (u.email === null && !known.has(u.id)) {
        skippedNoEmail++;
        continue;
      }
      const isAdmin = has(u, adminsGroup);
      const status = u.disabled ? "disabled" : "active";
      const update = {
        name: u.name,
        status,
        is_admin: isAdmin,
        synced_at: now,
        ...(u.email !== null && { email: u.email }),
      } as const;
      await t
        .insertInto("app.users")
        .values({
          id: u.id,
          // A null email reaches here only for a known user, so the update branch runs.
          email: u.email ?? "",
          name: u.name,
          status,
          is_admin: isAdmin,
          synced_at: now,
          created_at: now,
        })
        .onConflict((oc) => oc.column("id").doUpdateSet(update))
        .execute();
      await t
        .deleteFrom("app.user_groups")
        .where("user_id", "=", u.id)
        .execute();
      const names = [...new Set(u.groups.map((g) => g.name))];
      if (names.length > 0) {
        await t
          .insertInto("app.user_groups")
          .values(names.map((group_name) => ({ user_id: u.id, group_name })))
          .execute();
      }
      const role = isAdmin ? "admin" : "member";
      await t
        .insertInto("app.memberships")
        .values({
          user_id: u.id,
          org_id: config.org.id,
          role,
          created_at: now,
        })
        .onConflict((oc) =>
          oc.columns(["user_id", "org_id"]).doUpdateSet({ role }),
        )
        .execute();
      synced++;
    }

    if (confirmed.length > 0) {
      await t
        .updateTable("app.users")
        .set({ status: "removed", synced_at: now })
        .where("id", "in", confirmed)
        .execute();
    }

    const after = new Set(await activeMembers(t, usersGroup));
    const lost = before.filter((id) => !after.has(id));
    const statuses =
      lost.length === 0
        ? []
        : await t
            .selectFrom("app.users")
            .select(["id", "status"])
            .where("id", "in", lost)
            .execute();
    const reasons = new Map(statuses.map((r) => [r.id, r.status]));
    const ended: Ended[] = lost.map((id) => ({
      id,
      reason: reasonOf(reasons.get(id) ?? "active"),
    }));
    const line = await appendAudit(t, {
      actorSub: null,
      actorKind: "system",
      action: "identity.sync",
      after: { users: synced, ended: ended.length, skippedNoEmail, keptAbsent },
      result: "ok",
    });
    return { line, ended, synced };
  });
  deps.log(line);

  const done = new Set(ended.map((e) => e.id));
  let leftover: Ended[] = [];
  try {
    leftover = (await unrevokedNonMembers(deps)).filter((e) => !done.has(e.id));
  } catch (err) {
    // The next run converges; this run's own users must still be ended.
    const name = err instanceof Error ? err.name : "unknown";
    deps.log(`error: identity.sync converge ${name}`);
  }
  const all = [...ended, ...leftover];
  for (const e of all) {
    try {
      await endAccess(deps, e.id, e.reason);
    } catch (err) {
      const name = err instanceof Error ? err.name : "unknown";
      deps.log(`error: identity.access_ended ${e.id} ${name}`);
    }
  }
  // Not awaited: a hung vendor must not hold the sync. The rows are durable, and the nightly pass retries.
  if (all.length > 0) void deps.revokeVendors?.();
  return { ok: true, users: synced, ended: all.map((e) => e.id) };
}

// One flag per deps, shared by the loop and syncNow, so two runs never rewrite the groups at once.
const running = new WeakSet<ServerDeps>();

/** `syncDirectory` now, unless a sync (or the loop's sweep) is running. */
export async function syncNow(
  deps: ServerDeps,
): Promise<SyncResult | { ok: false; reason: "running" }> {
  if (running.has(deps)) return { ok: false, reason: "running" };
  running.add(deps);
  try {
    return await syncDirectory(deps);
  } finally {
    running.delete(deps);
  }
}

/**
 * Runs `syncDirectory`, then `sweepExpired`, 10 s from now and then every
 * `syncSeconds`, skipping a run while another sync is going. The timers
 * never keep the process alive.
 */
export function startDirectorySync(deps: ServerDeps): () => void {
  let every: ReturnType<typeof setInterval> | undefined;
  const tick = () => {
    if (running.has(deps)) return;
    running.add(deps);
    syncDirectory(deps)
      .catch((e: unknown) => {
        const name = e instanceof Error ? e.name : "unknown";
        deps.log(`error: identity.sync ${name}`);
      })
      .then(() => sweepExpired(deps))
      .catch((e: unknown) => {
        const name = e instanceof Error ? e.name : "unknown";
        deps.log(`error: desktop.sweep ${name}`);
      })
      .finally(() => {
        running.delete(deps);
      });
  };
  const first = setTimeout(() => {
    tick();
    every = setInterval(tick, deps.config.pocketId.syncSeconds * 1000);
    every.unref();
  }, FIRST_RUN_MS);
  first.unref();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
