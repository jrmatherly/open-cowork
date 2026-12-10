import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireAdmin } from "../http/principal.js";
import { liveGroups } from "../identity/access.js";
import { PocketIdError, USER_ID } from "../identity/pocket-id.js";
import { syncNow } from "../identity/sync.js";
import { adminWrite } from "./audit-write.js";

const PAGE = 50;

// Every refused sync and failed Pocket ID call, as it answers over HTTP.
const REFUSED = {
  email_taken: [409, "email_taken"],
  fetch_failed: [502, "pocket_id_unavailable"],
  implausible: [409, "sync_implausible"],
  running: [409, "sync_running"],
  username_taken: [409, "username_taken"],
} as const satisfies Record<string, [ContentfulStatusCode, string]>;

const refused = (why: keyof typeof REFUSED) => {
  const [status, code] = REFUSED[why];
  return new HttpError(status, code);
};

const GroupNames = z.array(z.string().min(1)).max(100);
const CreateBody = z.object({
  email: z.email().max(254),
  firstName: z.string().trim().min(1).max(50),
  lastName: z.string().trim().max(50).default(""),
  groups: GroupNames.default([]),
});
const GroupsBody = z.object({ groups: GroupNames });
// Postgres refuses a NUL in text, which would answer as a 500.
const NoNul = z.string().regex(/^[^\0]*$/);
const Cursor = z.tuple([NoNul, NoNul]);

/**
 * The email's local part, lower-cased and cut to 50, keeping only a-z, 0-9,
 * `.`, `_` and `-`, never at either end.
 * shortcut: a strict subset of Pocket ID v2.19.3's `username` rule, checked
 * against backend/internal/dto/validations.go:25; re-check it on a Pocket ID upgrade.
 */
export function usernameOf(email: string): string {
  return email
    .slice(0, email.lastIndexOf("@"))
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "")
    .slice(0, 50)
    .replace(/^[._-]+|[._-]+$/g, "");
}

/**
 * Runs a Pocket ID call, answering its failure as an HttpError. `on` maps the
 * statuses that mean something for this one call (a 409 on create, a 404 on a
 * user); any other 400 is pocket_id_rejected and any other failure is 502.
 */
async function pocket<T>(
  deps: ServerDeps,
  fn: () => Promise<T>,
  on: Partial<Record<number, HttpError>> = {},
): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof HttpError) throw e;
    const mapped =
      e instanceof PocketIdError && typeof e.status === "number"
        ? on[e.status]
        : undefined;
    if (mapped !== undefined) throw mapped;
    // Never the message: it can carry URLs or upstream text.
    const what = e instanceof PocketIdError ? e.status : (e as Error).name;
    deps.log(`error: pocket_id ${what}`);
    if (e instanceof PocketIdError && e.status === 400) {
      throw new HttpError(400, "pocket_id_rejected");
    }
    throw refused("fetch_failed");
  }
}

/** Whether the portal may list and edit `name`: open-cowork's own groups. */
function inScope(deps: ServerDeps, name: string): boolean {
  const { usersGroup, adminsGroup, groupPrefix } = deps.config.pocketId;
  return (
    name === usersGroup || name === adminsGroup || name.startsWith(groupPrefix)
  );
}

/** Pocket ID's ids for the group `names`; 400 when one is unknown or out of scope. */
async function groupIds(deps: ServerDeps, names: string[]): Promise<string[]> {
  const byName = new Map(
    (await deps.pocketId.listGroups())
      .filter((g) => inScope(deps, g.name))
      .map((g) => [g.name, g.id]),
  );
  return names.map((n) => {
    const id = byName.get(n);
    if (id === undefined) {
      throw new HttpError(400, "invalid_request", "A group does not exist");
    }
    return id;
  });
}

/** Syncs after a Pocket ID write; false when it could not run or failed. */
async function syncAfterWrite(deps: ServerDeps): Promise<boolean> {
  try {
    return (await syncNow(deps)).ok;
  } catch (e) {
    deps.log(`error: identity.sync ${e instanceof Error ? e.name : "unknown"}`);
    return false;
  }
}

/** Users & Groups: the synced directory, plus writes through Pocket ID. */
export function userRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const admin = requireAdmin(deps);
  const { usersGroup, adminsGroup } = deps.config.pocketId;

  app.get("/api/admin/users", admin, async (c) => {
    const q = c.req.query("q")?.trim() ?? "";
    if (q.includes("\0")) {
      throw new HttpError(400, "invalid_request", "The search is not valid");
    }
    const cursor = c.req.query("cursor");
    let after: [string, string] | undefined;
    if (cursor) {
      try {
        after = Cursor.parse(
          JSON.parse(Buffer.from(cursor, "base64url").toString()),
        );
      } catch {
        throw new HttpError(400, "invalid_request", "The cursor is not valid");
      }
    }
    let query = deps.db.kysely
      .selectFrom("app.users")
      .select(["id", "email", "name", "status", "last_login_at", "synced_at"])
      .orderBy("email")
      .orderBy("id")
      .limit(PAGE + 1);
    if (q !== "") {
      const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
      query = query.where((eb) =>
        eb.or([eb("email", "ilike", like), eb("name", "ilike", like)]),
      );
    }
    if (after !== undefined) {
      const [email, id] = after;
      query = query.where((eb) =>
        eb(eb.refTuple("email", "id"), ">", eb.tuple(email, id)),
      );
    }
    const rows = await query.execute();
    const page = rows.slice(0, PAGE);
    const memberships =
      page.length === 0
        ? []
        : await deps.db.kysely
            .selectFrom("app.user_groups")
            .select(["user_id", "group_name"])
            .where(
              "user_id",
              "in",
              page.map((r) => r.id),
            )
            .orderBy("group_name")
            .execute();
    const last = page.at(-1);
    return c.json({
      users: page.map((r) => ({
        id: r.id,
        email: r.email,
        name: r.name,
        status: r.status,
        groups: memberships
          .filter((m) => m.user_id === r.id)
          .map((m) => m.group_name),
        lastLoginAt: r.last_login_at,
        syncedAt: r.synced_at,
      })),
      next:
        rows.length > PAGE && last !== undefined
          ? Buffer.from(JSON.stringify([last.email, last.id])).toString(
              "base64url",
            )
          : null,
    });
  });

  app.get("/api/admin/groups", admin, async (c) => {
    // Live from Pocket ID: the synced table holds only groups someone is in,
    // so a new, empty group could never get its first member here.
    const [live, counts] = await Promise.all([
      pocket(deps, () => deps.pocketId.listGroups()),
      deps.db.kysely
        .selectFrom("app.user_groups as ug")
        .innerJoin("app.users as u", "u.id", "ug.user_id")
        .where("u.status", "=", "active")
        .select((eb) => ["ug.group_name", eb.fn.countAll<number>().as("n")])
        .groupBy("ug.group_name")
        .execute(),
    ]);
    const members = new Map(counts.map((r) => [r.group_name, Number(r.n)]));
    return c.json({
      groups: live
        .filter((g) => inScope(deps, g.name))
        .map((g) => ({
          name: g.name,
          friendlyName: g.friendlyName,
          members: members.get(g.name) ?? 0,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    });
  });

  app.post("/api/admin/sync", admin, async (c) => {
    // syncNow writes its own rows, so it runs before adminWrite (I1); a throw
    // is kept for adminWrite so even a crashed sync leaves an audit row.
    let r: Awaited<ReturnType<typeof syncNow>> | undefined;
    let thrown: unknown;
    try {
      r = await syncNow(deps);
    } catch (e) {
      thrown = e;
    }
    const body = r?.ok ? { users: r.users, ended: r.ended.length } : undefined;
    await adminWrite(
      deps,
      c,
      { action: "admin.sync", after: body },
      async () => {
        if (r === undefined) throw thrown;
        if (!r.ok) throw refused(r.reason);
      },
    );
    return c.json({ ok: true, ...body });
  });

  app.post("/api/admin/users", admin, async (c) => {
    const b = await readBody(c, CreateBody);
    const username = usernameOf(b.email);
    if (username === "") {
      throw new HttpError(
        400,
        "invalid_request",
        "The email gives no usable username",
      );
    }
    const groups = [...new Set([usersGroup, ...b.groups])];
    // fn calls Pocket ID only; the sync runs after the audit commits (I1).
    const { id } = await adminWrite(
      deps,
      c,
      {
        action: "admin.user.created",
        targetType: "user",
        after: { email: b.email, username, groups },
      },
      async () => {
        const userGroupIds = await pocket(deps, () => groupIds(deps, groups));
        return pocket(deps, () =>
          deps.pocketId
            .createUser({
              email: b.email,
              firstName: b.firstName,
              lastName: b.lastName,
              username,
              userGroupIds,
            })
            .catch((e: unknown) => {
              if (e instanceof PocketIdError && e.status === 409) {
                throw refused(
                  e.property === "email" ? "email_taken" : "username_taken",
                );
              }
              throw e;
            }),
        );
      },
    );
    return c.json({ id, synced: await syncAfterWrite(deps) }, 201);
  });

  app.put("/api/admin/users/:id/groups", admin, async (c) => {
    const id = c.req.param("id");
    if (!USER_ID.test(id)) throw new HttpError(404, "not_found");
    const groups = [...new Set((await readBody(c, GroupsBody)).groups)].sort();
    if (
      id.toLowerCase() ===
        (c.var.principal as Principal).userId.toLowerCase() &&
      !(groups.includes(adminsGroup) && groups.includes(usersGroup))
    ) {
      throw new HttpError(
        400,
        "self_demotion",
        "You cannot remove yourself from the admins or members group",
      );
    }
    const before = await liveGroups(deps.db, id);
    await adminWrite(
      deps,
      c,
      {
        action: "admin.user.groups_changed",
        targetType: "user",
        targetId: id,
        before: { groups: before.filter((g) => inScope(deps, g)) },
        after: { groups },
      },
      async () => {
        const unknown = { 404: new HttpError(404, "not_found") };
        const [ids, current] = await Promise.all([
          pocket(deps, () => groupIds(deps, groups)),
          pocket(deps, () => deps.pocketId.getUser(id), unknown),
        ]);
        // Groups outside open-cowork belong to other apps: always kept.
        const kept = current.groups
          .filter((g) => !inScope(deps, g.name))
          .map((g) => g.id);
        await pocket(
          deps,
          () => deps.pocketId.setUserGroups(id, [...ids, ...kept]),
          unknown,
        );
      },
    );
    return c.json({ synced: await syncAfterWrite(deps) });
  });

  return app;
}
