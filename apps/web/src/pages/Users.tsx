import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { ApiError, api, post } from "../api/client";

type User = {
  id: string;
  email: string;
  name: string | null;
  status: string;
  groups: string[];
  lastLoginAt: string | null;
  syncedAt: string;
};
type Group = { name: string; friendlyName: string; members: number };
type Page = { users: User[]; next: string | null };

// The server sends these codes with no message.
const TEXT: Record<string, string> = {
  sync_running: "A sync is already running. Try again shortly.",
  sync_implausible:
    "Pocket ID listed nobody in the members group, so nothing was changed.",
  pocket_id_unavailable: "Pocket ID did not answer. Try again shortly.",
  username_taken: "A user with that email or username already exists.",
  pocket_id_rejected:
    "Pocket ID refused the request. Check the email and names.",
};

const message = (e: unknown) =>
  (e instanceof ApiError && TEXT[e.code]) ||
  (e instanceof Error && e.message !== "" ? e.message : "The request failed");

/** Users & Groups: the synced directory, a manual sync, new users and group edits. */
export function Users() {
  const [q, setQ] = useState("");
  // The query behind the rows shown, so More and reloads never mix two searches.
  const [shown, setShown] = useState("");
  const [users, setUsers] = useState<User[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [groupsError, setGroupsError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<User | null>(null);
  const [busy, setBusy] = useState(false);

  // Only the newest load may write state; an older answer arriving late is dropped.
  const latest = useRef(0);
  const load = useCallback(async (query: string, cursor?: string) => {
    const mine = ++latest.current;
    const qs = new URLSearchParams({ q: query });
    if (cursor !== undefined) qs.set("cursor", cursor);
    // Group counts change only with a write or a sync, never with "More".
    // Settled apart: Pocket ID being down must not hide the synced users.
    const [page, g] = await Promise.allSettled([
      api<Page>(`/api/admin/users?${qs}`),
      cursor === undefined
        ? api<{ groups: Group[] }>("/api/admin/groups")
        : undefined,
    ]);
    if (mine !== latest.current) return;
    if (page.status === "fulfilled") {
      setUsers((u) =>
        cursor === undefined
          ? page.value.users
          : [...(u ?? []), ...page.value.users],
      );
      setNext(page.value.next);
      setError(null);
    } else {
      setError(message(page.reason));
    }
    if (g.status === "rejected") {
      setGroupsError(`Groups: ${message(g.reason)}`);
    } else if (g.value !== undefined) {
      setGroups(g.value.groups);
      setGroupsError(null);
    }
  }, []);

  useEffect(() => {
    void load("");
  }, [load]);

  // Focus follows the editor: into its heading on open, back to the opening button on close.
  const heading = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (editing !== null) {
      heading.current?.focus();
    } else {
      opener.current?.focus();
      opener.current = null;
    }
  }, [editing]);

  // Runs one write, then reloads the list from the start.
  async function act(fn: () => Promise<string>) {
    setBusy(true);
    setNotice(null);
    try {
      setNotice(await fn());
      setError(null);
      await load(shown);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  const syncNote = (synced: boolean) =>
    synced ? "" : " It appears here after the next sync.";

  const syncNow = () =>
    act(async () => {
      const r = await post<{ users: number; ended: number }>(
        "/api/admin/sync",
        {},
      );
      return `Synced ${r.users} users; ${r.ended} lost access.`;
    });

  function search(e: FormEvent) {
    e.preventDefault();
    setShown(q);
    void load(q);
  }

  function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    void act(async () => {
      const r = await post<{ synced: boolean }>("/api/admin/users", {
        email: f.get("email"),
        firstName: f.get("firstName"),
        lastName: f.get("lastName"),
        groups: f.getAll("groups"),
      });
      form.reset();
      return `User created.${syncNote(r.synced)}`;
    });
  }

  function saveGroups(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (editing === null) return;
    const chosen = new FormData(e.currentTarget).getAll("groups");
    const who = editing;
    void act(async () => {
      const r = await api<{ synced: boolean }>(
        `/api/admin/users/${encodeURIComponent(who.id)}/groups`,
        { method: "PUT", body: JSON.stringify({ groups: chosen }) },
      );
      setEditing(null);
      return `Groups saved for ${who.email}.${syncNote(r.synced)}`;
    });
  }

  const groupBoxes = (checked: string[]) => (
    <fieldset>
      <legend>Groups</legend>
      {groups.map((g) => (
        <label key={g.name} className="check">
          <input
            type="checkbox"
            name="groups"
            value={g.name}
            defaultChecked={checked.includes(g.name)}
          />
          {g.friendlyName}
        </label>
      ))}
    </fieldset>
  );

  return (
    <main className="wide">
      <h1>Users &amp; Groups</h1>
      {error !== null && <p role="alert">{error}</p>}
      {groupsError !== null && <p role="alert">{groupsError}</p>}
      {notice !== null && <p role="status">{notice}</p>}
      <button type="button" onClick={syncNow} disabled={busy}>
        Sync now
      </button>

      <search>
        <form onSubmit={search}>
          <label>
            Search by email or name
            <input value={q} onChange={(e) => setQ(e.target.value)} />
          </label>
          <button type="submit">Search</button>
        </form>
      </search>

      {users === null ? (
        error === null && <p role="status">Loading</p>
      ) : users.length === 0 ? (
        <p>{shown === "" ? "No users synced yet" : "No users match"}</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Email</th>
              <th>Name</th>
              <th>Status</th>
              <th>Groups</th>
              <th>Last sign-in</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id}>
                <td>{u.email}</td>
                <td>{u.name}</td>
                <td>{u.status}</td>
                <td>{u.groups.join(", ")}</td>
                <td>
                  {u.lastLoginAt === null
                    ? "Never"
                    : new Date(u.lastLoginAt).toLocaleString()}
                </td>
                <td>
                  <button
                    type="button"
                    className="secondary"
                    aria-label={`Edit groups for ${u.email}`}
                    onClick={(e) => {
                      opener.current = e.currentTarget;
                      setEditing(u);
                    }}
                  >
                    Edit groups
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {next !== null && (
        <button
          type="button"
          className="secondary"
          onClick={() => void load(shown, next)}
        >
          More
        </button>
      )}

      {editing !== null && (
        <form
          key={editing.id}
          aria-labelledby="edit-groups-heading"
          onSubmit={saveGroups}
        >
          <h2 id="edit-groups-heading" ref={heading} tabIndex={-1}>
            Groups for {editing.email}
          </h2>
          {groupBoxes(editing.groups)}
          <button type="submit" disabled={busy}>
            Save groups
          </button>
          <button
            type="button"
            className="secondary"
            onClick={() => setEditing(null)}
          >
            Cancel
          </button>
        </form>
      )}

      <h2>Groups</h2>
      <ul>
        {groups.map((g) => (
          <li key={g.name}>
            {g.friendlyName} ({g.name}): {g.members}
          </li>
        ))}
      </ul>

      <form aria-label="New user" onSubmit={create}>
        <h2>New user</h2>
        <p className="hint">
          The user always joins the members group. The username is the email's
          local part.
        </p>
        <label>
          Email
          <input name="email" type="email" required />
        </label>
        <label>
          First name
          <input name="firstName" required maxLength={50} />
        </label>
        <label>
          Last name
          <input name="lastName" maxLength={50} />
        </label>
        {groupBoxes([])}
        <button type="submit" disabled={busy}>
          Create user
        </button>
      </form>
    </main>
  );
}
