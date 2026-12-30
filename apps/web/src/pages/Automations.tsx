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
import { ApiError, api, post, send } from "../api/client";
import { ScrollTable } from "./ScrollTable";
import { MACROS, scheduleWords } from "./schedule-words";

// The JSON of P8's AutomationView, AutomationDetail and RunView (P8 Tasks 5 and 7), and P4's UserConnectionView.
type Status =
  | "ok"
  | "suspended_no_key"
  | "suspended_access"
  | "suspended_over_budget"
  | "invalid_model";
type View = {
  id: string;
  name: string;
  ownerUserId: string;
  ownerEmail: string;
  schedule: string;
  timeZone: string;
  model: string;
  enabled: boolean;
  activeDeadlineSeconds: number;
  status: Status;
  statusReason: string | null;
  nextRunAt: string | null;
  /** Missing from servers before 0.5.11, where it is unknown. */
  applied?: boolean;
  promptPreview: string;
  /** Missing from servers before archived rows were shown. */
  archivedAt?: string | null;
  /** Missing from servers before desktop automations, where all run in the cloud. */
  executionTarget?: "cloud" | "desktop";
};
type Detail = View & { prompt: string };
type Run = {
  jobName: string;
  trigger: "schedule" | "manual";
  startedAt: string | null;
  finishedAt: string | null;
  status:
    | "running"
    | "succeeded"
    | "failed"
    | "deadline_exceeded"
    // Only on a member's computer.
    | "queued"
    | "cancelled"
    | "skipped";
};
type Connection = {
  provider: string;
  status: string | null;
  externalAccountLabel: string | null;
  allowAutomations: boolean;
};
type User = { id: string; email: string };
type Provider = { id: string; displayName: string };
/** A panel list, or why it failed to load. */
type Part<T> = T[] | { error: string };
type Panel = {
  a: View;
  runs: Part<Run>;
  connections: Part<Connection>;
  log: { jobName: string; text: string } | null;
};
type Where = "page" | "new" | "edit" | "runs" | "panel";

const PAUSED: Record<Exclude<Status, "ok">, string> = {
  suspended_no_key: "the owner has no model key",
  suspended_access: "the owner is not a member",
  suspended_over_budget: "the agent reached its monthly budget",
  invalid_model: "the model is no longer offered",
};
const statusOf = (s: Status, reason: string | null) =>
  s === "ok"
    ? "OK"
    : `Paused: ${PAUSED[s] ?? s}${reason !== null ? ` (${reason})` : ""}`;

const RUN_STATUS: Record<Run["status"], string> = {
  running: "Running",
  succeeded: "Succeeded",
  failed: "Failed",
  deadline_exceeded: "Deadline exceeded",
  queued: "Waiting for the computer",
  cancelled: "Cancelled",
  skipped: "Missed",
};

const TEXT: Record<string, string> = {
  seat_limit_pending_d7:
    "No model key for the owner: the 5-user seat limit is still on (server setting OCW_D7_DECISION)",
  budget_not_configured:
    "No budget applies to the owner. Set a default budget first (Model keys & Budgets).",
  upstream_unavailable: "The budget service is not answering",
  owner_not_member: "The owner is not a member of the users group",
  already_running: "Already running",
  name_taken: "An automation with that name already exists",
  automation_not_runnable: "This automation cannot run now",
  automations_not_configured: "Automations are not enabled on this server",
};

// P8's AutomationInput rules, checked here so a bad form never reaches the server.
const NAME = /^[a-z0-9]([a-z0-9-]{0,36}[a-z0-9])?$/;
const PROMPT_MAX = 16000;
const DEADLINE_MIN = 60;
const DEADLINE_MAX = 7200;

type Input = {
  schedule: string;
  timeZone: string;
  model: string;
  prompt: string;
  activeDeadlineSeconds: number;
};

const onComputer = (a: View) => a.executionTarget === "desktop";

const text = (f: FormData, k: string) => String(f.get(k) ?? "");

function read(f: FormData): Input {
  return {
    schedule: text(f, "schedule").trim(),
    timeZone: text(f, "timeZone").trim(),
    model: text(f, "model"),
    prompt: text(f, "prompt"),
    activeDeadlineSeconds: Number(text(f, "activeDeadlineSeconds")),
  };
}

async function settle<T>(p: Promise<T[]>): Promise<Part<T>> {
  try {
    return await p;
  } catch (e) {
    return { error: errorText(e, TEXT) };
  }
}

const path = (a: View) => `/api/admin/automations/${encodeURIComponent(a.id)}`;
const runsOf = (a: View) =>
  settle(api<{ runs: Run[] }>(`${path(a)}/runs`).then((b) => b.runs));
const connectionsOf = (a: View) =>
  settle(
    api<{ connections: Connection[] }>(`${path(a)}/upstream`).then(
      (b) => b.connections,
    ),
  );

/** The first problem with the input, or null. */
function problem(i: Input): string | null {
  const fields = i.schedule.split(/\s+/);
  if (!MACROS.includes(i.schedule) && fields.length !== 5)
    return `Schedule: five fields (minute hour day month weekday) or one of ${MACROS.join(", ")}`;
  if (i.model === "") return "Choose a model";
  if (i.prompt.trim() === "" || i.prompt.length > PROMPT_MAX)
    return `Prompt: 1 to ${PROMPT_MAX} characters`;
  const d = i.activeDeadlineSeconds;
  if (!Number.isInteger(d) || d < DEADLINE_MIN || d > DEADLINE_MAX)
    return `Time limit: a whole number of seconds from ${DEADLINE_MIN} to ${DEADLINE_MAX}`;
  return null;
}

/** Automations: scheduled `opencode run` jobs and those on members' computers, their runs and logs, and the services they may use. */
export function Automations() {
  const [list, setList] = useState<View[] | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [off, setOff] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [loadErrors, setLoadErrors] = useState<string[]>([]);
  const [failure, setFailure] = useState<{
    where: Where;
    text: string;
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<Detail | null>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const editorHeading = useId();

  // Only the newest load may write state; an older answer arriving late is dropped.
  const latest = useRef(0);
  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const r = await api<{ automations: View[] }>("/api/admin/automations");
      if (mine !== latest.current) return;
      setList(r.automations);
      setOff(false);
      setListError(null);
    } catch (e) {
      if (mine !== latest.current) return;
      if (
        e instanceof ApiError &&
        (e.status === 404 || e.code === "automations_not_configured")
      )
        setOff(true);
      else setListError(errorText(e, TEXT));
    }
  }, []);

  useEffect(() => {
    void load();
    // This page's writes change neither list, so they load once.
    void Promise.allSettled([
      api<{ models: string[] }>("/api/admin/automations/models"),
      // shortcut: the first page (50) of the directory only; add search when orgs outgrow it.
      api<{ users: User[] }>("/api/admin/users"),
      api<{ providers: Provider[] }>("/api/admin/upstream-providers"),
    ]).then(([m, u, p]) => {
      if (m.status === "fulfilled") setModels(m.value.models);
      if (u.status === "fulfilled") setUsers(u.value.users);
      // Without the providers each service shows its id, which still works, so no alert.
      if (p.status === "fulfilled") setProviders(p.value.providers);
      setLoadErrors(
        (
          [
            [m, "Models: "],
            [u, "Users: "],
          ] as const
        ).flatMap(([r, label]) =>
          r.status === "rejected" ? [label + errorText(r.reason, TEXT)] : [],
        ),
      );
    });
  }, [load]);

  // Only the newest editor or panel load may open it; closing one also drops its loads in flight.
  const latestEditor = useRef(0);
  const { heading, opener } = useEditorFocus(editing);
  const closeEditor = () => {
    latestEditor.current++;
    setEditing(null);
  };

  const latestPanel = useRef(0);
  const panelFocus = useEditorFocus(panel?.a.id ?? null);
  const closePanel = () => {
    latestPanel.current++;
    setPanel(null);
  };
  async function showPanel(a: View) {
    const mine = ++latestPanel.current;
    const [runs, connections] = await Promise.all([
      runsOf(a),
      connectionsOf(a),
    ]);
    if (mine === latestPanel.current)
      setPanel({ a, runs, connections, log: null });
  }
  const serviceName = (id: string) =>
    providers.find((p) => p.id === id)?.displayName ?? id;
  /** Updates the open panel, if it is still the one for `a`. */
  const patchPanel = (a: View, part: Partial<Panel>) =>
    setPanel((p) => (p?.a.id === a.id ? { ...p, ...part } : p));

  // Runs one write, then reloads the list unless told not to. The error shows where the action was taken.
  async function act(
    fn: () => Promise<string>,
    { reload = true, where = "page" as Where } = {},
  ) {
    setBusy(true);
    setNotice(null);
    setFailure(null);
    try {
      setNotice(await fn());
      if (reload) await load();
    } catch (e) {
      setFailure({ where, text: errorText(e, TEXT) });
    } finally {
      setBusy(false);
    }
  }

  const failureAt = (where: Where) =>
    failure?.where === where && <p role="alert">{failure.text}</p>;

  const patch = (a: View, body: object) =>
    api<View>(path(a), { method: "PATCH", body: JSON.stringify(body) });

  function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const target = e.currentTarget;
    const f = new FormData(target);
    const name = text(f, "name");
    const ownerUserId = text(f, "ownerUserId");
    const input = read(f);
    const bad = !NAME.test(name)
      ? "Name: lowercase letters, digits and hyphens, 1 to 38 characters, starting and ending with a letter or digit"
      : ownerUserId === ""
        ? "Choose an owner"
        : problem(input);
    if (bad !== null) return setFailure({ where: "new", text: bad });
    const { timeZone, ...rest } = input;
    void act(
      async () => {
        await post("/api/admin/automations", {
          name,
          ownerUserId,
          ...rest,
          ...(timeZone !== "" && { timeZone }),
          enabled: f.get("enabled") === "on",
        });
        target.reset();
        return `${name} created.`;
      },
      { where: "new" },
    );
  }

  function save(e: FormEvent<HTMLFormElement>, a: Detail) {
    e.preventDefault();
    const input = read(new FormData(e.currentTarget));
    const bad = problem(input);
    if (bad !== null) return setFailure({ where: "edit", text: bad });
    const changed = Object.fromEntries(
      Object.entries(input).filter(
        ([k, v]) => v !== "" && v !== a[k as keyof Input],
      ),
    );
    if (Object.keys(changed).length === 0)
      return setFailure({ where: "edit", text: "Nothing changed" });
    void act(
      async () => {
        await patch(a, changed);
        closeEditor();
        return `${a.name} saved.`;
      },
      { where: "edit" },
    );
  }

  async function openEditor(control: HTMLElement, a: View) {
    const mine = ++latestEditor.current;
    opener.current = control;
    setFailure(null);
    try {
      const d = await api<Detail>(path(a));
      if (mine === latestEditor.current) setEditing(d);
    } catch (e) {
      if (mine === latestEditor.current)
        setFailure({ where: "page", text: errorText(e, TEXT) });
    }
  }

  function toggle(a: View) {
    void act(async () => {
      await patch(a, { enabled: !a.enabled });
      return `${a.name} ${a.enabled ? "disabled" : "enabled"}.`;
    });
  }

  function runNow(control: HTMLElement, a: View) {
    void act(
      async () => {
        let r: { jobName: string };
        try {
          r = await post<{ jobName: string }>(`${path(a)}/run`, {});
        } catch (e) {
          const status =
            e instanceof ApiError && e.code === "automation_not_runnable"
              ? (e.body as { status?: Status } | null)?.status
              : undefined;
          if (status !== undefined)
            throw new Error(
              `Cannot run while ${statusOf(status, null).toLowerCase()}`,
            );
          throw e;
        }
        if (panel?.a.id === a.id) patchPanel(a, { runs: await runsOf(a) });
        else {
          panelFocus.opener.current = control;
          await showPanel(a);
        }
        return `Started ${r.jobName}.`;
      },
      { reload: false, where: panel?.a.id === a.id ? "runs" : "page" },
    );
  }

  function remove(a: View) {
    if (
      !window.confirm(
        onComputer(a)
          ? `Delete ${a.name}? Its schedule and its runs are deleted. The chats it made stay on the member's computer.`
          : `Delete ${a.name}? Its schedule, its runs and their logs are deleted, and its tokens are revoked.`,
      )
    )
      return;
    void act(async () => {
      await api(path(a), { method: "DELETE" });
      if (panel?.a.id === a.id) closePanel();
      if (editing?.id === a.id) closeEditor();
      return `${a.name} deleted.`;
    });
  }

  function showLog(a: View, jobName: string) {
    void act(
      async () => {
        const r = await send(
          `${path(a)}/runs/${encodeURIComponent(jobName)}/log`,
        );
        patchPanel(a, { log: { jobName, text: await r.text() } });
        return `Log of ${jobName} loaded.`;
      },
      { reload: false, where: "runs" },
    );
  }

  function optIn(a: View, c: Connection) {
    void act(
      async () => {
        try {
          await api(`${path(a)}/upstream/${encodeURIComponent(c.provider)}`, {
            method: "PUT",
            body: JSON.stringify({ allowAutomations: !c.allowAutomations }),
          });
        } catch (e) {
          if (e instanceof ApiError && e.code === "owner_only")
            throw new Error(
              `Only the automation's owner (${a.ownerEmail}) can change this`,
            );
          throw e;
        }
        patchPanel(a, { connections: await connectionsOf(a) });
        return `${serviceName(c.provider)} ${c.allowAutomations ? "no longer" : "now"} usable by automations of ${a.ownerEmail}.`;
      },
      { reload: false, where: "panel" },
    );
  }

  /** The fields create and edit share; name and owner are fixed once created. */
  const common = (d: Detail | null) => (
    <>
      <label>
        Schedule (cron, five fields, or a macro like @daily)
        <input name="schedule" defaultValue={d?.schedule} />
      </label>
      <label>
        Time zone (
        {d ? "empty keeps the current zone" : "empty means America/New_York"})
        <input
          name="timeZone"
          placeholder="America/New_York"
          defaultValue={d?.timeZone}
        />
      </label>
      <label>
        Model
        <select name="model" defaultValue={d?.model ?? ""}>
          {d === null && <option value="">Choose a model…</option>}
          {[...new Set([...(d ? [d.model] : []), ...models])].map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </select>
      </label>
      <label>
        Prompt
        <textarea
          name="prompt"
          rows={6}
          maxLength={PROMPT_MAX}
          defaultValue={d?.prompt}
        />
      </label>
      <label>
        Time limit per run (seconds, {DEADLINE_MIN} to {DEADLINE_MAX})
        <input
          name="activeDeadlineSeconds"
          type="number"
          min={DEADLINE_MIN}
          max={DEADLINE_MAX}
          step="1"
          defaultValue={d?.activeDeadlineSeconds ?? 900}
        />
      </label>
    </>
  );

  // The accessible name starts with the visible text (WCAG 2.5.3).
  const rowButton = (
    label: string,
    text: string,
    onClick: (e: MouseEvent<HTMLButtonElement>) => void,
    disabled = false,
  ) => (
    <button
      type="button"
      className="secondary"
      aria-label={label}
      disabled={busy || disabled}
      onClick={onClick}
    >
      {text}
    </button>
  );

  return (
    <main className="wide">
      <h1>Automations</h1>
      {listError !== null && <p role="alert">{listError}</p>}
      {!off &&
        loadErrors.map((e) => (
          <p role="alert" key={e}>
            {e}
          </p>
        ))}
      {failureAt("page")}
      {notice !== null && <p role="status">{notice}</p>}

      {off ? (
        <p>Not enabled on this server</p>
      ) : list === null ? (
        listError === null && <p role="status">Loading</p>
      ) : (
        <>
          {list.length === 0 ? (
            <p>No automations yet</p>
          ) : (
            <ScrollTable label="Automations">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Owner</th>
                  <th>Schedule</th>
                  <th>Model</th>
                  <th>On</th>
                  <th>Status</th>
                  <th>Runs on</th>
                  <th>Next run</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {list.map((a) => {
                  const words = scheduleWords(a.schedule);
                  return (
                    <tr key={a.id}>
                      <td>{a.name}</td>
                      <td>{a.ownerEmail}</td>
                      <td title={words === a.schedule ? undefined : a.schedule}>
                        {words} ({a.timeZone})
                      </td>
                      <td>{a.model}</td>
                      <td>
                        {a.archivedAt ? "Archived" : a.enabled ? "Yes" : "No"}
                      </td>
                      <td>{statusOf(a.status, a.statusReason)}</td>
                      <td>{onComputer(a) ? "Member's computer" : "Cloud"}</td>
                      <td>
                        {a.applied === false
                          ? "Not applied yet; retrying within 10 minutes"
                          : when(a.nextRunAt)}
                      </td>
                      <td>
                        {/* Only its own computer may turn on, change or start one that runs there. */}
                        {(a.enabled || !onComputer(a)) &&
                          rowButton(
                            `${a.enabled ? "Disable" : "Enable"} ${a.name}`,
                            a.enabled ? "Disable" : "Enable",
                            () => toggle(a),
                          )}
                        {!onComputer(a) &&
                          rowButton(
                            `Run now: ${a.name}`,
                            "Run now",
                            (e) => runNow(e.currentTarget, a),
                            a.status !== "ok",
                          )}
                        {rowButton(`Runs for ${a.name}`, "Runs", (e) => {
                          panelFocus.opener.current = e.currentTarget;
                          setFailure(null);
                          void showPanel(a);
                        })}
                        {!onComputer(a) &&
                          rowButton(`Edit ${a.name}`, "Edit", (e) => {
                            void openEditor(e.currentTarget, a);
                          })}
                        {rowButton(`Delete ${a.name}`, "Delete", () =>
                          remove(a),
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </ScrollTable>
          )}

          {editing !== null && (
            <form
              key={editing.id}
              aria-labelledby={editorHeading}
              noValidate
              onSubmit={(e) => save(e, editing)}
            >
              <h2 id={editorHeading} ref={heading} tabIndex={-1}>
                Edit {editing.name}
              </h2>
              <p className="hint">
                Owner {editing.ownerEmail}. The name and owner cannot change;
                delete and create again instead.
              </p>
              <fieldset>
                <legend>Automation</legend>
                {common(editing)}
              </fieldset>
              {failureAt("edit")}
              <button type="submit" disabled={busy}>
                Save
              </button>
              <button type="button" className="secondary" onClick={closeEditor}>
                Cancel
              </button>
            </form>
          )}

          {panel !== null && (
            <section aria-label={`Runs and services for ${panel.a.name}`}>
              <h2 ref={panelFocus.heading} tabIndex={-1}>
                Runs of {panel.a.name}
              </h2>
              <p className="hint">
                {onComputer(panel.a)
                  ? "These ran on the member's computer. Only the member can read what a run said, in the OpenWork app."
                  : "Succeeded means the model answered; a tool failure shows only in the log."}
              </p>
              {failureAt("runs")}
              {!Array.isArray(panel.runs) ? (
                <p role="alert">{panel.runs.error}</p>
              ) : panel.runs.length === 0 ? (
                <p>No runs yet</p>
              ) : (
                <ScrollTable label={`Runs of ${panel.a.name}`}>
                  <thead>
                    <tr>
                      {!onComputer(panel.a) && (
                        <>
                          <th>Job</th>
                          <th>Trigger</th>
                        </>
                      )}
                      <th>Started</th>
                      <th>Finished</th>
                      <th>Status</th>
                      {!onComputer(panel.a) && <th>Log</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {panel.runs.map((r) => (
                      <tr key={r.jobName}>
                        {!onComputer(panel.a) && (
                          <>
                            <td>{r.jobName}</td>
                            <td>
                              {r.trigger === "manual" ? "Manual" : "Schedule"}
                            </td>
                          </>
                        )}
                        <td>{when(r.startedAt)}</td>
                        <td>{when(r.finishedAt)}</td>
                        <td>{RUN_STATUS[r.status] ?? r.status}</td>
                        {!onComputer(panel.a) && (
                          <td>
                            {rowButton(`Log for ${r.jobName}`, "Log", () =>
                              showLog(panel.a, r.jobName),
                            )}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </ScrollTable>
              )}
              {panel.log !== null && (
                <>
                  <h3>Log of {panel.log.jobName}</h3>
                  <pre>{panel.log.text}</pre>
                </>
              )}

              {/* A run on a computer uses its member's own tools, whatever is allowed here. */}
              {!onComputer(panel.a) && (
                <section aria-label={`Services for ${panel.a.name}`}>
                  <h3>Services automations may use</h3>
                  <p className="hint">
                    Per service, this covers every automation{" "}
                    {panel.a.ownerEmail} owns. Only {panel.a.ownerEmail} can
                    change it.
                  </p>
                  {failureAt("panel")}
                  {!Array.isArray(panel.connections) ? (
                    <p role="alert">{panel.connections.error}</p>
                  ) : panel.connections.length === 0 ? (
                    <p>The owner has no connected services</p>
                  ) : (
                    <ScrollTable label={`Services of ${panel.a.name}`}>
                      <thead>
                        <tr>
                          <th>Service</th>
                          <th>Account</th>
                          <th>Status</th>
                          <th>Automations may use it</th>
                          <th>Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {panel.connections.map((c) => (
                          <tr key={c.provider}>
                            <td>{serviceName(c.provider)}</td>
                            <td>{c.externalAccountLabel ?? "—"}</td>
                            <td>{c.status ?? "Not connected"}</td>
                            <td>{c.allowAutomations ? "Yes" : "No"}</td>
                            <td>
                              {/* P8: the route changes nothing without a connection. */}
                              {c.status !== null &&
                                rowButton(
                                  `${c.allowAutomations ? "Stop allowing" : "Allow"} automations to use ${serviceName(c.provider)}`,
                                  c.allowAutomations
                                    ? "Stop allowing"
                                    : "Allow",
                                  () => optIn(panel.a, c),
                                )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </ScrollTable>
                  )}
                </section>
              )}
              <button type="button" className="secondary" onClick={closePanel}>
                Close runs
              </button>
            </section>
          )}

          <form aria-label="New automation" noValidate onSubmit={create}>
            <h2>New automation</h2>
            <fieldset>
              <legend>Automation</legend>
              <label>
                Name
                <input name="name" />
              </label>
              <label>
                Owner (it runs with their model key and connections)
                <select name="ownerUserId" defaultValue="">
                  <option value="">Choose an owner…</option>
                  {users.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.email}
                    </option>
                  ))}
                </select>
              </label>
              {common(null)}
              <label className="check">
                <input type="checkbox" name="enabled" defaultChecked />
                Enabled
              </label>
            </fieldset>
            {failureAt("new")}
            <button type="submit" disabled={busy}>
              Create automation
            </button>
          </form>
        </>
      )}
    </main>
  );
}
