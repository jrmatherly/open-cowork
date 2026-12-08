import { appendAudit, type Db, withTx } from "@open-cowork/core";
import type { ServerDeps } from "../deps.js";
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

async function failed(
  deps: ServerDeps,
  reason: "fetch_failed" | "implausible",
  error: unknown,
): Promise<SyncResult> {
  const line = await withTx(deps.db, (t) =>
    appendAudit(t, {
      actorSub: null,
      actorKind: "system",
      action: "identity.sync",
      after: { error },
      result: "error",
    }),
  );
  deps.log(line);
  return { ok: false, reason };
}

/**
 * Brings users, groups and memberships in line with Pocket ID, then ends the
 * access of everyone who stopped being a member. A failed or implausible
 * listing changes nothing.
 */
export async function syncDirectory(deps: ServerDeps): Promise<SyncResult> {
  const { db, config } = deps;
  const { usersGroup, adminsGroup } = config.pocketId;
  const now = new Date(deps.now());
  let pocket: PocketUser[];
  try {
    pocket = await deps.pocketId.listUsers();
  } catch (e) {
    return failed(
      deps,
      "fetch_failed",
      e instanceof PocketIdError ? e.status : "unknown",
    );
  }
  const has = (u: PocketUser, group: string) =>
    u.groups.some((g) => g.name === group);

  // An empty members group most likely means a broken listing, not a mass exit.
  if (
    !pocket.some((u) => has(u, usersGroup)) &&
    (await activeMembers(db.kysely, usersGroup)).length > 0
  ) {
    return failed(deps, "implausible", "implausible");
  }

  const groups = new Map<string, PocketUser["groups"][number]>();
  for (const u of pocket) for (const g of u.groups) groups.set(g.name, g);
  const pocketIds = pocket.map((u) => u.id);

  const { line, ended, synced } = await withTx(db, async (t) => {
    const before = await activeMembers(t, usersGroup);

    // A group renamed in Pocket ID keeps its id: drop the old row to free it.
    await t
      .deleteFrom("app.groups")
      .where("pocket_id", "is not", null)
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
    if (groups.size > 0) {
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

    let absent = t
      .updateTable("app.users")
      .set({ status: "removed", synced_at: now });
    if (pocketIds.length > 0) absent = absent.where("id", "not in", pocketIds);
    await absent.execute();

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
    const ended = lost.map((id) => {
      const s = reasons.get(id);
      return {
        id,
        reason:
          s === "removed" || s === "disabled" ? s : ("not_member" as const),
      };
    });
    const line = await appendAudit(t, {
      actorSub: null,
      actorKind: "system",
      action: "identity.sync",
      after: { users: synced, ended: ended.length, skippedNoEmail },
      result: "ok",
    });
    return { line, ended, synced };
  });
  deps.log(line);

  for (const e of ended) await endAccess(deps, e.id, e.reason);
  return { ok: true, users: synced, ended: ended.map((e) => e.id) };
}

/**
 * Runs `syncDirectory` 10 s from now, then every `syncSeconds`, skipping a run
 * while the previous one is going. The timers never keep the process alive.
 */
export function startDirectorySync(deps: ServerDeps): () => void {
  let running = false;
  let every: ReturnType<typeof setInterval> | undefined;
  const tick = () => {
    if (running) return;
    running = true;
    syncDirectory(deps)
      .catch((e: unknown) => {
        const name = e instanceof Error ? e.name : "unknown";
        deps.log(`error: identity.sync ${name}`);
      })
      .finally(() => {
        running = false;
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
