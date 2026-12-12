import {
  type FormEvent,
  type MouseEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { errorText, useEditorFocus, when } from "../api/admin";
import { ApiError, api, post } from "../api/client";
import { ScrollTable } from "./ScrollTable";

// The JSON of P7's WorkspaceView and the GET /api/admin/workspaces body (P7 Task 10).
type State = "absent" | "suspended" | "starting" | "ready" | "full" | "revoked";
type Workspace = {
  userId: string;
  email: string;
  slug: string;
  host: string;
  state: State;
  lastActiveAt: string | null;
  idleMinutes: number;
  nodeName: string | null;
};
type List = {
  workspaces: Workspace[];
  settings: { idleMinutes: number; maxRunning: number };
};

const STATE: Record<State, string> = {
  absent: "Not created",
  suspended: "Suspended",
  starting: "Starting",
  ready: "Ready",
  full: "Waiting for a free slot",
  revoked: "Access ended",
};
const RUNNING: State[] = ["ready", "starting"];

const MISMATCH = "The slug did not match; nothing was purged";
const TEXT: Record<string, string> = {
  seat_limit_pending_d7:
    "No model key for this user: until the D7 decision is recorded, at most 5 users get a key",
  budget_not_configured:
    "No budget applies to this user. Set a default budget first (Model keys & Budgets).",
  upstream_unavailable: "The budget service is not answering",
  models_not_configured: "Models are not configured on this server",
  workspaces_not_configured: "Workspaces are not enabled",
  workspace_quota_exceeded:
    "No room for a new workspace: purge a departed member's workspace first",
  no_model_keys:
    "The model proxy has no model key yet, so no models can be offered",
  confirm_required: MISMATCH,
  not_found: "Not found; it may have been removed",
};

// P7 Task 10: PATCH takes idleMinutes 5..1440.
const IDLE_MIN = 5;
const IDLE_MAX = 1440;

/** Workspaces: each user's workspace state, resume, suspend, idle timeout, remove and purge. */
export function Workspaces() {
  const [data, setData] = useState<List | null>(null);
  const [off, setOff] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<Workspace | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const editorHeading = useId();

  // Only the newest load may write state; an older answer arriving late is dropped.
  const latest = useRef(0);
  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const list = await api<List>("/api/admin/workspaces");
      if (mine !== latest.current) return;
      setData(list);
      setOff(null);
      setError(null);
    } catch (e) {
      if (mine !== latest.current) return;
      if (e instanceof ApiError && e.status === 404) {
        setOff("Not enabled on this server");
      } else if (
        e instanceof ApiError &&
        e.code === "workspaces_not_configured"
      ) {
        setOff("Workspaces are not enabled");
      } else {
        setError(errorText(e, TEXT));
      }
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const { heading, opener } = useEditorFocus(editing);

  // Runs one write, then reloads (a write changes state on the server). An editor action's error shows inside the editor.
  async function act(fn: () => Promise<string>, { inEditor = false } = {}) {
    setBusy(true);
    setNotice(null);
    setError(null);
    setEditorError(null);
    try {
      setNotice(await fn());
      await load();
    } catch (e) {
      const text =
        e instanceof ApiError && e.code === "full" && data !== null
          ? `All ${data.settings.maxRunning} slots in use. Suspend a running workspace first.`
          : errorText(e, TEXT);
      (inEditor ? setEditorError : setError)(text);
    } finally {
      setBusy(false);
    }
  }

  const path = (w: Workspace, rest = "") =>
    `/api/admin/workspaces/${encodeURIComponent(w.userId)}${rest}`;

  function resume(w: Workspace) {
    void act(async () => {
      const r = await post<{ state: State }>(path(w, "/resume"), {});
      return `Resume requested for ${w.email}. State now: ${STATE[r.state] ?? r.state}.`;
    });
  }

  function suspend(w: Workspace) {
    if (
      !window.confirm(
        `Suspend the workspace for ${w.email}? It stops now; its sandbox and data are kept.`,
      )
    )
      return;
    void act(async () => {
      await post(path(w, "/suspend"), {});
      return `Suspended the workspace for ${w.email}.`;
    });
  }

  const del = (w: Workspace, body: object, done: string) =>
    act(async () => {
      await api(path(w), { method: "DELETE", body: JSON.stringify(body) });
      return `${done} the workspace for ${w.email}.`;
    });

  function remove(w: Workspace) {
    if (
      window.confirm(
        `Remove the workspace address for ${w.email}? It stops if running, and its route and access policy are deleted; the sandbox and its data are kept.`,
      )
    )
      void del(w, { purge: false }, "Removed");
  }

  // P7: open-cowork owns the storage volume and purge deletes it, so the user's files go.
  function purge(w: Workspace) {
    const typed = window.prompt(
      `Purge the workspace for ${w.email}? Every file stored in it is deleted, along with its address, sandbox, service and secret. This cannot be undone. Type its slug, ${w.slug}, to confirm.`,
    );
    if (typed === null) return;
    if (typed !== w.slug) return setError(MISMATCH);
    void del(w, { purge: true, confirm: typed }, "Purged");
  }

  function saveIdle(e: FormEvent<HTMLFormElement>, w: Workspace) {
    e.preventDefault();
    const idleMinutes = Number(
      new FormData(e.currentTarget).get("idleMinutes"),
    );
    if (
      !Number.isInteger(idleMinutes) ||
      idleMinutes < IDLE_MIN ||
      idleMinutes > IDLE_MAX
    )
      return setEditorError(
        `Enter a whole number of minutes from ${IDLE_MIN} to ${IDLE_MAX}`,
      );
    void act(
      async () => {
        await api(path(w), {
          method: "PATCH",
          body: JSON.stringify({ idleMinutes }),
        });
        setEditing(null);
        return `Idle timeout for ${w.email} set to ${idleMinutes} minutes.`;
      },
      { inEditor: true },
    );
  }

  // The accessible name starts with the visible text (WCAG 2.5.3).
  const rowButton = (
    label: string,
    text: string,
    onClick: (e: MouseEvent<HTMLButtonElement>) => void,
  ) => (
    <button
      type="button"
      className="secondary"
      aria-label={label}
      disabled={busy}
      onClick={onClick}
    >
      {text}
    </button>
  );

  return (
    <main className="wide">
      <h1>Workspaces</h1>
      {error !== null && <p role="alert">{error}</p>}
      {notice !== null && <p role="status">{notice}</p>}

      {off !== null ? (
        <p>{off}</p>
      ) : data === null ? (
        error === null && <p role="status">Loading</p>
      ) : (
        <>
          <p className="hint">
            At most {data.settings.maxRunning} running at once. Default idle
            timeout: {data.settings.idleMinutes} minutes.
          </p>
          {data.workspaces.length === 0 ? (
            <p>No one has a workspace yet</p>
          ) : (
            <ScrollTable label="Workspaces">
              <thead>
                <tr>
                  <th>User</th>
                  <th>Slug</th>
                  <th>State</th>
                  <th>Last active</th>
                  <th>Idle timeout</th>
                  <th>Node</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {data.workspaces.map((w) => (
                  <tr key={w.userId}>
                    <td>{w.email}</td>
                    <td>{w.slug}</td>
                    <td>{STATE[w.state] ?? w.state}</td>
                    <td>{when(w.lastActiveAt)}</td>
                    <td>{w.idleMinutes} min</td>
                    <td>{w.nodeName ?? "—"}</td>
                    <td>
                      {RUNNING.includes(w.state)
                        ? rowButton(
                            `Suspend workspace for ${w.email}`,
                            "Suspend",
                            () => suspend(w),
                          )
                        : w.state !== "revoked" &&
                          rowButton(
                            `Resume workspace for ${w.email}`,
                            "Resume",
                            () => resume(w),
                          )}
                      {rowButton(
                        `Idle timeout for ${w.email}`,
                        "Idle timeout",
                        (e) => {
                          opener.current = e.currentTarget;
                          setEditorError(null);
                          setEditing(w);
                        },
                      )}
                      {rowButton(
                        `Remove workspace for ${w.email}`,
                        "Remove",
                        () => remove(w),
                      )}
                      {rowButton(
                        `Purge workspace for ${w.email}`,
                        "Purge",
                        () => purge(w),
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </ScrollTable>
          )}
        </>
      )}

      {editing !== null && (
        <form
          key={editing.userId}
          aria-labelledby={editorHeading}
          noValidate
          onSubmit={(e) => saveIdle(e, editing)}
        >
          <h2 id={editorHeading} ref={heading} tabIndex={-1}>
            Idle timeout for {editing.email}
          </h2>
          <label>
            Suspend after this many idle minutes
            <input
              name="idleMinutes"
              type="number"
              min={IDLE_MIN}
              max={IDLE_MAX}
              step="1"
              defaultValue={editing.idleMinutes}
            />
          </label>
          {editorError !== null && <p role="alert">{editorError}</p>}
          <button type="submit" disabled={busy}>
            Save idle timeout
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
    </main>
  );
}
