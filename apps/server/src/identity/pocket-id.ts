export type PocketUser = {
  id: string;
  email: string | null;
  username: string;
  name: string;
  disabled: boolean;
  groups: { id: string; name: string; friendlyName: string }[];
};

/** Pocket ID's admin API (v3: under `/api/admin`). The only code that knows its URLs. */
export interface PocketIdAdmin {
  listUsers(): Promise<PocketUser[]>;
  listGroups(): Promise<PocketGroup[]>;
  /** `userGroupIds` sets the new user's groups in the same call. */
  createUser(u: {
    email: string;
    firstName: string;
    lastName: string;
    username: string;
    userGroupIds: string[];
  }): Promise<{ id: string }>;
  /** One user, live; a PocketIdError 404 when Pocket ID has none. */
  getUser(userId: string): Promise<PocketUser>;
  /** Replaces the user's groups. */
  setUserGroups(userId: string, groupIds: string[]): Promise<void>;
}

export type PocketGroup = { id: string; name: string; friendlyName: string };

/**
 * `code` is Pocket ID's error code, e.g. `already_in_use`; `property` is its
 * `details.property`, the field an `already_in_use` names (`email`, `username`).
 */
export class PocketIdError extends Error {
  override name = "PocketIdError";
  constructor(
    readonly status: number | "timeout" | "inconsistent",
    readonly code?: string,
    readonly property?: string,
  ) {
    super(`pocket id ${status}${code === undefined ? "" : ` ${code}`}`);
  }
}

type UserDto = {
  id: string;
  email: string | null;
  username: string;
  firstName: string;
  lastName: string | null;
  displayName: string;
  disabled: boolean;
  // Go encodes a nil slice as null.
  userGroups: { id: string; name: string; friendlyName: string }[] | null;
};

type Page<T> = {
  data: T[];
  pagination: { totalPages: number; totalItems: number; currentPage: number };
};

const PAGE_LIMIT = 100;

// Pocket ID's FullName, which is also its `name` claim.
function nameOf(u: UserDto): string {
  const full = `${u.firstName ?? ""} ${u.lastName ?? ""}`.trim();
  return full || u.displayName || u.username;
}

const toUser = (u: UserDto): PocketUser => ({
  id: u.id,
  email: u.email,
  username: u.username,
  name: nameOf(u),
  disabled: u.disabled,
  groups: (u.userGroups ?? []).map((g) => ({
    id: g.id,
    name: g.name,
    friendlyName: g.friendlyName,
  })),
});

/**
 * A Pocket ID user id: a UUID. Anything else is an unknown user, never sent:
 * `..` could resolve the URL to another admin endpoint, and Postgres answers a
 * non-UUID with a 500, not a 404.
 */
export const USER_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function userPath(userId: string): string {
  if (!USER_ID.test(userId)) throw new PocketIdError(404);
  return `/api/admin/users/${userId}`;
}

export function createPocketIdAdmin(opts: {
  issuer: string;
  apiKey: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): PocketIdAdmin {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 10_000;

  /** The parsed body when the answer is OK; a PocketIdError otherwise. */
  async function call<T>(url: URL, init: RequestInit = {}): Promise<T> {
    try {
      const res = await doFetch(url, {
        ...init,
        headers: {
          "X-API-Key": opts.apiKey,
          accept: "application/json",
          ...(init.body !== undefined && {
            "content-type": "application/json",
          }),
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          code?: unknown;
          details?: { property?: unknown } | null;
        } | null;
        const code = typeof body?.code === "string" ? body.code : undefined;
        const property = body?.details?.property;
        throw new PocketIdError(
          res.status,
          code,
          typeof property === "string" ? property : undefined,
        );
      }
      const text = await res.text();
      try {
        return (text === "" ? undefined : JSON.parse(text)) as T;
      } catch {
        // A proxy's HTML page answered 200 in Pocket ID's place.
        throw new PocketIdError("inconsistent");
      }
    } catch (e) {
      if (e instanceof Error && e.name === "TimeoutError") {
        throw new PocketIdError("timeout");
      }
      throw e;
    }
  }

  /** Every item of a paged list, checked against its own totals. */
  async function listAll<T extends { id: string }>(path: string): Promise<T[]> {
    const byId = new Map<string, T>();
    let page: Page<T>;
    let n = 1;
    do {
      const url = new URL(path, opts.issuer);
      url.searchParams.set("pagination[page]", String(n));
      url.searchParams.set("pagination[limit]", String(PAGE_LIMIT));
      // Without a sort the order is unstable, and offset pages can skip an item.
      url.searchParams.set("sort[column]", "createdAt");
      url.searchParams.set("sort[direction]", "asc");
      page = await call<Page<T>>(url);
      // Paging past the end, or a proxy ignoring the query, must not loop or drop items.
      if (page.pagination.currentPage !== n++) {
        throw new PocketIdError("inconsistent");
      }
      for (const item of page.data) byId.set(item.id, item);
    } while (page.pagination.currentPage < page.pagination.totalPages);
    if (byId.size !== page.pagination.totalItems) {
      throw new PocketIdError("inconsistent");
    }
    return [...byId.values()];
  }

  return {
    async listUsers() {
      return (await listAll<UserDto>("/api/admin/users")).map(toUser);
    },
    async getUser(userId) {
      return toUser(
        await call<UserDto>(new URL(userPath(userId), opts.issuer)),
      );
    },
    async listGroups() {
      return (await listAll<PocketGroup>("/api/admin/user-groups")).map(
        (g) => ({
          id: g.id,
          name: g.name,
          friendlyName: g.friendlyName,
        }),
      );
    },
    async createUser(u) {
      // Pocket ID stores displayName as sent, with no default; its own admin
      // form sends the full name, and its user list shows it.
      const displayName = `${u.firstName} ${u.lastName}`.trim();
      const created = await call<{ id?: unknown } | undefined>(
        new URL("/api/admin/users", opts.issuer),
        { method: "POST", body: JSON.stringify({ ...u, displayName }) },
      );
      // A lost insert race can answer 201 with an empty user; a non-UUID id could never be edited later.
      const id = created?.id;
      if (typeof id !== "string" || !USER_ID.test(id)) {
        throw new PocketIdError("inconsistent");
      }
      return { id };
    },
    async setUserGroups(userId, groupIds) {
      await call(new URL(`${userPath(userId)}/user-groups`, opts.issuer), {
        method: "PUT",
        body: JSON.stringify({ userGroupIds: groupIds }),
      });
    },
  };
}
