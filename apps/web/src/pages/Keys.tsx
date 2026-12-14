import {
  type FormEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { errorText, useEditorFocus, when } from "../api/admin";
import { ApiError, api, post } from "../api/client";
import { ScrollTable } from "./ScrollTable";

type SpendWindow = { usedPercent: number; resetsAt: string | null };
type BudgetStatus = {
  weekly: SpendWindow;
  daily: SpendWindow;
  concurrency: { limit: number; inUse: number };
  blocked: boolean;
};
type Defaults = {
  weeklyUsd: number;
  dailyUsd: number;
  concurrency: number;
  weeklyReset: string;
};
type KeyHolder = {
  userId: string;
  email: string;
  keyPreview: string;
  override: boolean;
  status: BudgetStatus;
};
type Override = {
  userId: string;
  weeklyUsd: number;
  dailyUsd: number;
  concurrency: number;
};
type Budgets = {
  defaults: Defaults | null;
  users: KeyHolder[];
  overrides: Override[];
};
type DirectoryUser = { id: string; email: string };
type Editing = { userId: string; email: string };

// The server's own defaults (`budgets.ts`); an omitted concurrency resets to 3.
const CONCURRENCY_DEFAULT = 3;
const WEEKLY_RESET_DEFAULT = "Wed 13:00";
// The server's WEEKLY_RESET_PATTERN (`plan-schedule.ts`); it is case-sensitive.
const WEEKLY_RESET_PATTERN =
  "(Mon|Tue|Wed|Thu|Fri|Sat|Sun) ([01]\\d|2[0-3]):[0-5]\\d";
const DAILY_ABOVE_WEEKLY = "The daily limit cannot be above the weekly limit.";

const TURN_ON =
  "This turns on models for every member. While the 5-user seat limit is on (server setting OCW_D7_DECISION), a 6th user gets no key.";
const RESET_WARNING =
  "Changing the weekly reset resets every user's spent budget window now. Continue?";
const ROTATE_PENDING =
  "Rotated. The new key is still being set up and usually works within 5 minutes; if it does not, the model service may need attention.";

const KEY_ACTIONS = {
  rotate: {
    ask: (email: string) =>
      `Rotate the model key for ${email}? The old key stops working, and a new key resets their spent budget window.`,
    done: "Rotated",
  },
  revoke: {
    ask: (email: string) =>
      `Revoke the model key for ${email}? The key stops working now, but a new key is issued automatically on their next sync, with a fresh budget window. To remove their access, remove them from the members group (Users & Groups).`,
    done: "Revoked",
  },
};

const TEXT: Record<string, string> = {
  upstream_unavailable: "The budget service is not answering",
  no_model_key: "This user has no key yet",
  budget_not_configured:
    "No budget applies to this user. Set a default budget first.",
  not_found: "That user is not in the directory",
  default_budget_missing:
    "Set a default budget before removing this user's override",
};

const percent = (w: SpendWindow) => `${w.usedPercent.toFixed(1)}%`;
const usd = (x: number) => `$${x.toFixed(2)}`;
const budgetText = (o: Override | undefined) =>
  o === undefined
    ? "Default"
    : `Override: ${usd(o.weeklyUsd)}/week, ${usd(o.dailyUsd)}/day`;
const num = (f: FormData, name: string) => Number(f.get(name));
const dailyAboveWeekly = (f: FormData) =>
  num(f, "dailyUsd") > num(f, "weeklyUsd");

/** Model keys & Budgets: the default budget, per-user overrides, and key rotation or revocation. */
export function Keys() {
  const [data, setData] = useState<Budgets | null>(null);
  const [directory, setDirectory] = useState<DirectoryUser[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [directoryError, setDirectoryError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState<"default" | "override" | null>(null);
  const editorHeading = useId();

  // Only the newest load may write state; an older answer arriving late is dropped.
  const latest = useRef(0);
  const load = useCallback(async () => {
    const mine = ++latest.current;
    const [b, d] = await Promise.allSettled([
      api<Budgets>("/api/admin/budgets"),
      // shortcut: the first page (50) of the directory only; add search when orgs outgrow it.
      api<{ users: DirectoryUser[] }>("/api/admin/users"),
    ]);
    if (mine !== latest.current) return;
    if (b.status === "fulfilled") {
      setData(b.value);
      setError(null);
    } else {
      setError(errorText(b.reason, TEXT));
    }
    if (d.status === "fulfilled") {
      setDirectory(d.value.users);
      setDirectoryError(null);
    } else {
      setDirectoryError(`Users: ${errorText(d.reason, TEXT)}`);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const { heading, opener } = useEditorFocus(editing);

  // Runs one write, then reloads.
  async function act(fn: () => Promise<string>) {
    setInvalid(null);
    setBusy(true);
    setNotice(null);
    try {
      setNotice(await fn());
      setError(null);
      await load();
    } catch (e) {
      setError(errorText(e, TEXT));
    } finally {
      setBusy(false);
    }
  }

  const defaults = data?.defaults ?? null;
  const defaultConcurrency = defaults?.concurrency ?? CONCURRENCY_DEFAULT;

  function saveDefault(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    if (dailyAboveWeekly(f)) return setInvalid("default");
    const weeklyReset = String(f.get("weeklyReset"));
    const warning =
      defaults === null
        ? TURN_ON
        : weeklyReset !== defaults.weeklyReset
          ? RESET_WARNING
          : null;
    if (warning !== null && !window.confirm(warning)) return;
    void act(async () => {
      await api("/api/admin/budgets/default", {
        method: "PUT",
        body: JSON.stringify({
          weeklyUsd: num(f, "weeklyUsd"),
          dailyUsd: num(f, "dailyUsd"),
          concurrency: num(f, "concurrency"),
          weeklyReset,
        }),
      });
      return "Default budget saved.";
    });
  }

  function putOverride(who: Editing, body: unknown, done: string) {
    void act(async () => {
      await api(`/api/admin/budgets/${encodeURIComponent(who.userId)}`, {
        method: "PUT",
        body: JSON.stringify(body),
      });
      setEditing(null);
      return `${done} for ${who.email}.`;
    });
  }

  function saveOverride(e: FormEvent<HTMLFormElement>, who: Editing) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    if (dailyAboveWeekly(f)) return setInvalid("override");
    // A user's own budget row is enough for that user to get a key, even with no default.
    if (
      defaults === null &&
      !window.confirm(
        `This turns on models for ${who.email} alone, while the default budget is still unset. Continue?`,
      )
    )
      return;
    putOverride(
      who,
      {
        weeklyUsd: num(f, "weeklyUsd"),
        dailyUsd: num(f, "dailyUsd"),
        concurrency: num(f, "concurrency"),
      },
      "Budget override saved",
    );
  }

  function open(control: HTMLElement | null, who: Editing) {
    opener.current = control;
    setInvalid(null);
    setEditing(who);
  }

  function keyAction(u: KeyHolder, action: keyof typeof KEY_ACTIONS) {
    if (!window.confirm(KEY_ACTIONS[action].ask(u.email))) return;
    void act(async () => {
      try {
        await post(
          `/api/admin/model-keys/${encodeURIComponent(u.userId)}/${action}`,
          {},
        );
      } catch (e) {
        // The new key is committed before it is pushed; the reconciler finishes the push.
        if (
          action === "rotate" &&
          e instanceof ApiError &&
          e.code === "upstream_unavailable"
        )
          return ROTATE_PENDING;
        throw e;
      }
      return `${KEY_ACTIONS[action].done} the key for ${u.email}.`;
    });
  }

  function overrideAny(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const id = new FormData(e.currentTarget).get("userId");
    const u = directory.find((x) => x.id === id);
    if (u === undefined) return;
    open(
      e.nativeEvent instanceof SubmitEvent ? e.nativeEvent.submitter : null,
      {
        userId: u.id,
        email: u.email,
      },
    );
  }

  const holders = new Set(data?.users.map((u) => u.userId));
  const pickable = directory.filter((u) => !holders.has(u.id));
  const overrideOf = (userId: string | undefined) =>
    data?.overrides.find((o) => o.userId === userId);
  const editingOverride = overrideOf(editing?.userId);
  // An override freezes this limit: default-budget changes skip users with one.
  const editingConcurrency =
    editingOverride?.concurrency ??
    data?.users.find((x) => x.userId === editing?.userId)?.status.concurrency
      .limit ??
    defaultConcurrency;

  return (
    <main className="wide">
      <h1>Model keys &amp; Budgets</h1>
      {error !== null && <p role="alert">{error}</p>}
      {directoryError !== null && <p role="alert">{directoryError}</p>}
      {notice !== null && <p role="status">{notice}</p>}

      {data === null ? (
        error === null && <p role="status">Loading</p>
      ) : (
        <>
          <form
            key={JSON.stringify(defaults)}
            aria-label="Default budget"
            onSubmit={saveDefault}
          >
            <h2>Default budget</h2>
            {defaults === null && (
              <p>Models are off until a default budget is set</p>
            )}
            <label>
              Weekly limit (USD)
              <input
                name="weeklyUsd"
                type="number"
                min="0.01"
                step="0.01"
                required
                defaultValue={defaults?.weeklyUsd}
              />
            </label>
            <label>
              Daily limit (USD)
              <input
                name="dailyUsd"
                type="number"
                min="0.01"
                step="0.01"
                required
                defaultValue={defaults?.dailyUsd}
              />
            </label>
            <label>
              Concurrent requests per user
              <input
                name="concurrency"
                type="number"
                min="1"
                max="8"
                step="1"
                required
                defaultValue={defaultConcurrency}
              />
            </label>
            <label>
              Weekly reset (UTC, like Wed 13:00)
              <input
                name="weeklyReset"
                required
                pattern={WEEKLY_RESET_PATTERN}
                title="A three-letter day and a 24-hour UTC time, like Wed 13:00"
                defaultValue={defaults?.weeklyReset ?? WEEKLY_RESET_DEFAULT}
              />
            </label>
            {invalid === "default" && <p role="alert">{DAILY_ABOVE_WEEKLY}</p>}
            <button type="submit" disabled={busy}>
              Save default budget
            </button>
          </form>

          <h2>Keys</h2>
          {data.users.length === 0 ? (
            <p>No one holds a model key yet</p>
          ) : (
            <ScrollTable label="Model keys">
              <thead>
                <tr>
                  <th>Email</th>
                  <th>Key</th>
                  <th>Weekly used</th>
                  <th>Daily used</th>
                  <th>Requests running</th>
                  <th>Budget</th>
                  <th>Weekly reset</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {data.users.map((u) => (
                  <tr key={u.userId}>
                    <td>{u.email}</td>
                    <td>{u.keyPreview}</td>
                    <td>{percent(u.status.weekly)}</td>
                    <td>{percent(u.status.daily)}</td>
                    <td>
                      {u.status.concurrency.inUse} of{" "}
                      {u.status.concurrency.limit}
                    </td>
                    <td>
                      {budgetText(overrideOf(u.userId))}
                      {u.status.blocked && ", blocked"}
                    </td>
                    <td>{when(u.status.weekly.resetsAt)}</td>
                    <td>
                      <button
                        type="button"
                        className="secondary"
                        aria-label={`Edit budget for ${u.email}`}
                        onClick={(e) =>
                          open(e.currentTarget, {
                            userId: u.userId,
                            email: u.email,
                          })
                        }
                      >
                        Edit budget
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        aria-label={`Rotate key for ${u.email}`}
                        disabled={busy}
                        onClick={() => keyAction(u, "rotate")}
                      >
                        Rotate key
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        aria-label={`Revoke key for ${u.email}`}
                        disabled={busy}
                        onClick={() => keyAction(u, "revoke")}
                      >
                        Revoke key
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </ScrollTable>
          )}

          <form aria-label="Override for any user" onSubmit={overrideAny}>
            <h2>Override for any user</h2>
            <p className="hint">
              For a user who has no key yet. The override applies once they get
              one.
            </p>
            <label>
              User
              <select name="userId">
                {pickable.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.email}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="submit"
              className="secondary"
              disabled={pickable.length === 0}
            >
              Edit budget
            </button>
          </form>
        </>
      )}

      {editing !== null && (
        <form
          key={editing.userId}
          aria-labelledby={editorHeading}
          onSubmit={(e) => saveOverride(e, editing)}
        >
          <h2 id={editorHeading} ref={heading} tabIndex={-1}>
            Budget for {editing.email}
          </h2>
          <label>
            Weekly limit (USD)
            <input
              name="weeklyUsd"
              type="number"
              min="0.01"
              step="0.01"
              required
              defaultValue={editingOverride?.weeklyUsd}
            />
          </label>
          <label>
            Daily limit (USD)
            <input
              name="dailyUsd"
              type="number"
              min="0.01"
              step="0.01"
              required
              defaultValue={editingOverride?.dailyUsd}
            />
          </label>
          <label>
            Concurrent requests
            <input
              name="concurrency"
              type="number"
              min="1"
              max="8"
              step="1"
              required
              defaultValue={editingConcurrency}
            />
          </label>
          {invalid === "override" && <p role="alert">{DAILY_ABOVE_WEEKLY}</p>}
          {defaults === null && (
            <p className="hint">No default budget to return to</p>
          )}
          <button type="submit" disabled={busy}>
            Save override
          </button>
          <button
            type="button"
            className="secondary"
            disabled={busy || defaults === null}
            onClick={() =>
              putOverride(editing, null, "Budget reset to the default")
            }
          >
            Reset to default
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
