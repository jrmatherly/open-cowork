export type PocketUser = {
  id: string;
  email: string | null;
  username: string;
  name: string;
  disabled: boolean;
  groups: { id: string; name: string; friendlyName: string }[];
};

/** Pocket ID's admin API. The only code that knows its URLs. */
export interface PocketIdAdmin {
  listUsers(): Promise<PocketUser[]>;
}

/** `code` is Pocket ID's error code, e.g. `not_signed_in`. */
export class PocketIdError extends Error {
  override name = "PocketIdError";
  constructor(
    readonly status: number | "timeout" | "inconsistent",
    readonly code?: string,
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

type UsersPage = {
  data: UserDto[];
  pagination: { totalPages: number; totalItems: number; currentPage: number };
};

const PAGE_LIMIT = 100;

// Pocket ID's FullName, which is also its `name` claim.
function nameOf(u: UserDto): string {
  const full = `${u.firstName ?? ""} ${u.lastName ?? ""}`.trim();
  return full || u.displayName || u.username;
}

export function createPocketIdAdmin(opts: {
  issuer: string;
  apiKey: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): PocketIdAdmin {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 10_000;

  async function getPage(n: number): Promise<UsersPage> {
    const url = new URL("/api/users", opts.issuer);
    url.searchParams.set("pagination[page]", String(n));
    url.searchParams.set("pagination[limit]", String(PAGE_LIMIT));
    // Without a sort the order is unstable, and offset pages can skip a user.
    url.searchParams.set("sort[column]", "createdAt");
    url.searchParams.set("sort[direction]", "asc");
    try {
      const res = await doFetch(url, {
        headers: { "X-API-Key": opts.apiKey, accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          code?: unknown;
        } | null;
        const code = typeof body?.code === "string" ? body.code : undefined;
        throw new PocketIdError(res.status, code);
      }
      const page = (await res.json()) as UsersPage;
      // Paging past the end, or a proxy ignoring the query, must not loop or drop users.
      if (page.pagination.currentPage !== n) {
        throw new PocketIdError("inconsistent");
      }
      return page;
    } catch (e) {
      if (e instanceof Error && e.name === "TimeoutError") {
        throw new PocketIdError("timeout");
      }
      throw e;
    }
  }

  return {
    async listUsers() {
      const byId = new Map<string, PocketUser>();
      let page: UsersPage;
      let n = 1;
      do {
        page = await getPage(n++);
        for (const u of page.data) {
          byId.set(u.id, {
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
        }
      } while (page.pagination.currentPage < page.pagination.totalPages);
      if (byId.size !== page.pagination.totalItems) {
        throw new PocketIdError("inconsistent");
      }
      return [...byId.values()];
    },
  };
}
