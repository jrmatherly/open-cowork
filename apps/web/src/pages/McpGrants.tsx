import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { errorText, when } from "../api/admin";
import { ApiError, api, post, send } from "../api/client";
import { ScrollTable } from "./ScrollTable";

type ClientKind = "desktop" | "cli" | "workspace" | "automation";
type Grant = {
  id: string;
  subjectType: "user" | "group" | "all";
  subject: string | null;
  backend: string;
  tool: string | null;
  effect: "permit" | "forbid";
  actions: ("call" | "read")[];
  conditions: { clientKind?: ClientKind; readOnlyOnly?: boolean };
  createdBy: string;
  // The server's lookups of `subject` (user grants only) and `createdBy`; null when unknown.
  subjectEmail?: string | null;
  createdByEmail?: string | null;
};
type Backend = { id: string; title: string; sortsBeforeHelper?: boolean };
// The body of `GET /api/admin/mcp/skills/canary` (`SkillCanaryState` in `mcp/skill-canary.ts`).
type Canary = {
  checkedAt: string;
  index: "ours" | "other" | "missing" | "unreachable";
  absent: "missing" | "served" | "unknown";
  agents: Canary["index"];
  agentsDetail?: string;
  sortsBeforeHelper: string[] | null;
  detail?: string;
};
// The body of P4's `view` (`mcp/policy/admin-routes.ts`), which exports no type.
type PolicyVersionView = {
  version: number;
  status:
    | "draft"
    | "pending"
    | "applied"
    | "invalid"
    | "unknown"
    | "rolled_back"
    | "superseded";
  error: string | null;
  sha256: string;
  createdBy: string;
  createdByEmail?: string | null;
  createdAt: string;
  appliedAt: string | null;
};
type Preview = {
  cedar: string;
  valid: boolean;
  errors: string[];
  diff: { added: string[]; removed: string[] };
  sortsBeforeAppBackend?: string[];
};
type DryRun = { decision: "allow" | "deny"; policyIds: string[] };
type TestResult = DryRun & { sentence: string };
type Outcome = { role: "status" | "alert"; text: string };
type Where = "page" | "grant" | "allow" | "test";

const POLL_MS = 2000;
// 150 s: an apply plus its restore can stay pending for about 240 s.
const POLL_LIMIT = 75;
const POLL_FAILS = 3;
const CLIENT_KINDS: ClientKind[] = [
  "desktop",
  "cli",
  "workspace",
  "automation",
];
// `COMPOSITE_TOOLS` in the server's `mcp/cedar/compile.ts`, which the browser bundle cannot import.
const COMPOSITES = [
  "execute_capability",
  "get_skill",
  "list_skills",
  "search_capabilities",
];
const CANARY: Record<Canary["index"], string> = {
  ours: "members get the org skill catalog",
  other: "another backend answers the org skill catalog",
  missing: "no backend serves the org skill catalog",
  unreachable: "the org skill catalog could not be read",
};
const CANARY_AGENTS: Record<Canary["index"], string> = {
  ours: "members get the org agents",
  other: "another backend answers the org agents",
  missing: "no backend serves the org agents",
  unreachable: "the org agents could not be read",
};

const NOT_CONNECTED = "MCP is not connected to a cluster on this server";
const TEXT: Record<string, string> = {
  cluster_unavailable: NOT_CONNECTED,
  publish_in_progress: "A publish is already running",
};
const RESTARTS = "restarts vMCP and drops every open MCP session.";
const BATCHED = "Grant edits since the last publish all go live together.";
// A rollback re-applies that version's stored policy and leaves mcp_grants alone.
const GRANTS_KEPT =
  "The grants list is not changed, so the next publish applies the grants as listed.";
const UNKNOWN: Record<string, string> = {
  interrupted: "the server restarted during the apply",
  apply_failed: "the apply failed on the server",
};

const isAllowListEntry = (g: Grant) =>
  g.effect === "permit" && g.conditions.clientKind === "automation";
const text = (f: FormData, name: string) => String(f.get(name) ?? "").trim();

function appWarning(ids?: string[] | null): string[] {
  if (ids === null) {
    return [
      "Could not check whether another backend can stop a vetted app page from loading.",
    ];
  }
  return ids?.length
    ? [
        `These backends sort before a vetted app backend. If one serves the same page address, that app page fails to load: ${ids.join(", ")}`,
      ]
    : [];
}

function canaryOf(c: Canary): Outcome {
  const backends =
    c.sortsBeforeHelper === null
      ? " The backend list could not be read."
      : c.sortsBeforeHelper.length > 0
        ? ` Backends that sort before the skills helper: ${c.sortsBeforeHelper.join(", ")}.`
        : "";
  const served = c.absent === "served";
  const bad =
    c.index !== "ours" || served || c.agents !== "ours" || backends !== "";
  // A policy from before the agents' read permit refuses the read.
  const publish =
    c.agentsDetail === "read_http_403"
      ? " Publish the MCP policy to let members read them."
      : "";
  return {
    role: bad ? "alert" : "status",
    text: `Checked ${when(c.checkedAt)}: ${CANARY[c.index]}${c.detail ? ` (${c.detail})` : ""}${served ? "; a backend serves a skill URI the catalog does not list" : ""}; ${CANARY_AGENTS[c.agents]}${c.agentsDetail ? ` (${c.agentsDetail})` : ""}.${publish}${backends}`,
  };
}

function outcomeOf(v: PolicyVersionView): Outcome {
  if (v.status === "applied") {
    return { role: "status", text: `Version ${v.version} applied.` };
  }
  if (v.status === "invalid") {
    // A Cedar parse failure stops before vMCP is touched; any other failure restores the newest applied row, else the seed.
    const after = v.error?.startsWith("cedar_parse:")
      ? "vMCP was not changed."
      : "vMCP was sent back to the last applied version, or to the Git seed (no grants) when none is left, as after a failed re-apply.";
    return {
      role: "alert",
      text: `This version was not applied: ${v.error ?? "no reason given"}. ${after}`,
    };
  }
  if (v.status === "unknown") {
    return {
      role: "alert",
      text: `Apply state unknown: ${UNKNOWN[v.error ?? ""] ?? v.error ?? "no reason given"}. vMCP may run this version or an older one. Publish again to settle it.`,
    };
  }
  return { role: "status", text: `Version ${v.version} is ${v.status}.` };
}

/** MCP Grants: grant edits, the draft preview, publish and rollback, and test-as-user. */
export function McpGrants() {
  const [grants, setGrants] = useState<Grant[] | null>(null);
  // null until loaded, so a failed load never reads as "every backend is gone".
  const [backends, setBackends] = useState<Backend[] | null>(null);
  const [versions, setVersions] = useState<PolicyVersionView[]>([]);
  const [users, setUsers] = useState<{ id: string; email: string }[]>([]);
  const [groups, setGroups] = useState<{ name: string }[]>([]);
  const [automations, setAutomations] = useState<
    { id: string; name: string }[]
  >([]);
  const [disconnected, setDisconnected] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [failure, setFailure] = useState<{
    where: Where;
    text: string;
  } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [gone, setGone] = useState<Grant[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  // undefined: not loaded; null: not checked yet; "off": the server runs no canary.
  const [canary, setCanary] = useState<Canary | null | "off">();
  const [busy, setBusy] = useState(false);
  const [running, setRunning] = useState<number | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [dryRun, setDryRun] = useState<TestResult | null>(null);
  const [everyone, setEveryone] = useState(false);

  // Only the newest load may write state; an older answer arriving late is dropped.
  const latest = useRef(0);
  const load = useCallback(async () => {
    const mine = ++latest.current;
    const [g, b, v, u, gr, au, ca] = await Promise.allSettled([
      api<{ grants: Grant[] }>("/api/admin/mcp/grants"),
      api<{ backends: Backend[] }>("/api/admin/mcp/backends"),
      api<{ versions: PolicyVersionView[] }>("/api/admin/mcp/policy/versions"),
      // shortcut: the first page (50) of the directory only; add search when orgs outgrow it.
      api<{ users: { id: string; email: string }[] }>("/api/admin/users"),
      // Optional: automations answer 503 unless configured; either failing only shortens a list.
      api<{ groups: { name: string }[] }>("/api/admin/groups"),
      api<{
        automations: { id: string; name: string; executionTarget?: string }[];
      }>("/api/admin/automations"),
      api<{ canary: Canary | null }>("/api/admin/mcp/skills/canary"),
    ]);
    if (mine !== latest.current) return;
    const failed = [g, b, v, u].flatMap((r) =>
      r.status === "rejected" ? [r.reason] : [],
    );
    setDisconnected(
      failed.some(
        (e) => e instanceof ApiError && e.code === "cluster_unavailable",
      ),
    );
    setErrors([...new Set(failed.map((e) => errorText(e, TEXT)))]);
    if (g.status === "fulfilled") setGrants(g.value.grants);
    if (b.status === "fulfilled") setBackends(b.value.backends);
    if (u.status === "fulfilled") setUsers(u.value.users);
    if (gr.status === "fulfilled") setGroups(gr.value.groups);
    // One on a member's computer calls as the desktop app, so no automation rule matches it.
    if (au.status === "fulfilled")
      setAutomations(
        au.value.automations.filter((a) => a.executionTarget !== "desktop"),
      );
    if (ca.status === "fulfilled") setCanary(ca.value.canary);
    else if (
      ca.reason instanceof ApiError &&
      ca.reason.code === "canary_unavailable"
    )
      setCanary("off");
    if (v.status === "fulfilled") {
      setVersions(v.value.versions);
      const pending = v.value.versions.find((x) => x.status === "pending");
      if (pending !== undefined) setRunning((r) => r ?? pending.version);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (running === null) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let polls = 0;
    let fails = 0;
    const finish = (o: Outcome) => {
      setOutcome(o);
      setRunning(null);
    };
    const poll = async () => {
      polls += 1;
      let v: PolicyVersionView;
      try {
        v = await api<PolicyVersionView>(
          `/api/admin/mcp/policy/versions/${running}`,
        );
      } catch (e) {
        if (stopped) return;
        fails += 1;
        if (fails >= POLL_FAILS || polls >= POLL_LIMIT) {
          finish({ role: "alert", text: errorText(e, TEXT) });
        } else {
          timer = setTimeout(poll, POLL_MS);
        }
        return;
      }
      if (stopped) return;
      fails = 0;
      if (v.status !== "pending") {
        finish(outcomeOf(v));
        void load();
      } else if (polls >= POLL_LIMIT) {
        finish({ role: "status", text: "Still applying; check back" });
      } else {
        timer = setTimeout(poll, POLL_MS);
      }
    };
    setOutcome(null);
    timer = setTimeout(poll, POLL_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [running, load]);

  // A refusal shows where the action was taken. A write reloads either way: a 409 means another admin's apply is now pending.
  async function act(
    fn: () => Promise<string | null>,
    { reload = true, where = "page" as Where } = {},
  ) {
    setBusy(true);
    setNotice(null);
    setFailure(null);
    setGone([]);
    setWarnings([]);
    try {
      setNotice(await fn());
    } catch (e) {
      setFailure({ where, text: errorText(e, TEXT) });
    } finally {
      if (reload) await load();
      setBusy(false);
    }
  }

  // A backend's title where it is synced, else its id.
  const titleOf = (id: string) =>
    backends?.find((b) => b.id === id)?.title ?? id;
  const target = (g: Pick<Grant, "backend" | "tool">) =>
    `${titleOf(g.backend)}${g.tool === null ? " (all tools)" : ` / ${g.tool}`}`;
  const rowName = (
    g: Pick<Grant, "subject" | "subjectEmail" | "backend" | "tool">,
  ) => `${g.subjectEmail ?? g.subject ?? "everyone"} on ${target(g)}`;

  // A client-side check failure replaces any earlier notice.
  const refuseAt = (where: Where, text: string) => {
    setNotice(null);
    setFailure({ where, text });
  };

  const failureAt = (where: Where) =>
    failure?.where === where && <p role="alert">{failure.text}</p>;

  function ask(question: string, fn: () => Promise<string | null>) {
    if (window.confirm(question)) void act(fn);
  }

  // Grants on a backend P4's sync has since removed; the server's message names only the first.
  const goneFrom = (list: Backend[]) => {
    const ids = new Set(list.map((b) => b.id));
    return (grants ?? []).filter((g) => !ids.has(g.backend));
  };

  async function startApply(path: string) {
    try {
      const r = await post<{
        versionId: number;
        status: string;
        warnings?: { code: string; message: string }[];
        // Null when the server could not read the backend list; a rollback has none.
        sortsBeforeAppBackend?: string[] | null;
      }>(path, {});
      setWarnings([
        ...(r.warnings?.map((w) => w.message) ?? []),
        ...appWarning(r.sortsBeforeAppBackend),
      ]);
      if (r.status === "pending") {
        setRunning(r.versionId);
        return null;
      }
      return `Nothing changed; version ${r.versionId} is already applied.`;
    } catch (e) {
      if (e instanceof ApiError && e.code === "unknown_backend") {
        const fresh = await api<{ backends: Backend[] }>(
          "/api/admin/mcp/backends",
        );
        setGone(goneFrom(fresh.backends));
        return null;
      }
      throw e;
    }
  }

  function publish() {
    const missing = backends === null ? [] : goneFrom(backends);
    if (missing.length > 0) return setGone(missing);
    ask(`Publish the current grants? Publishing ${RESTARTS} ${BATCHED}`, () =>
      startApply("/api/admin/mcp/policy/publish"),
    );
  }

  // Re-apply is a rollback to the applied row, for when a failed restore left vMCP's state in doubt.
  function applyStored(v: number, verb: "Roll back to" | "Re-apply") {
    // P4 restores the newest applied row on failure, and a failed re-apply leaves none.
    const fallback =
      verb === "Re-apply"
        ? " If the re-apply fails, vMCP falls back to the Git seed (no grants) until the next publish."
        : "";
    ask(
      `${verb} version ${v}? This ${RESTARTS}${fallback} ${GRANTS_KEPT}`,
      () => startApply(`/api/admin/mcp/policy/versions/${v}/apply`),
    );
  }

  function sync() {
    void act(async () => {
      const r = await post<{ synced: number }>(
        "/api/admin/mcp/backends/sync",
        {},
      );
      return `Synced ${r.synced} backends.`;
    });
  }

  function addGrant(e: FormEvent<HTMLFormElement>, where: Where) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const body = {
      subjectType: text(f, "subjectType"),
      subject: text(f, "subjectType") === "all" ? null : text(f, "subject"),
      backend: text(f, "backend"),
      tool: text(f, "tool") || null,
      effect: text(f, "effect"),
      actions: f.getAll("actions"),
      conditions: {
        ...(text(f, "clientKind") !== "" && {
          clientKind: text(f, "clientKind"),
        }),
        ...(f.get("readOnlyOnly") !== null && { readOnlyOnly: true }),
      },
    };
    if (body.subject === "") return refuseAt(where, "Name the user or group.");
    if (body.actions.length === 0)
      return refuseAt(where, "Pick at least one action.");
    const form = e.currentTarget;
    void act(
      async () => {
        await post("/api/admin/mcp/grants", body);
        form.reset();
        return "Grant added. Publish to apply it.";
      },
      { where },
    );
  }

  function remove(g: Grant) {
    ask(
      `Remove ${rowName(g)}? If published, it stays live until the next publish.`,
      async () => {
        await send(`/api/admin/mcp/grants/${encodeURIComponent(g.id)}`, {
          method: "DELETE",
        });
        return "Grant removed. Publish to apply it.";
      },
    );
  }

  function showPreview() {
    void act(
      async () => {
        const p = await post<Preview>("/api/admin/mcp/policy/preview", {});
        setPreview(p);
        setWarnings(appWarning(p.sortsBeforeAppBackend));
        return null;
      },
      { reload: false },
    );
  }

  function testAsUser(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const backend = text(f, "backend") || null;
    const tool = text(f, "tool");
    setDryRun(null);
    if ((backend === null) !== COMPOSITES.includes(tool)) {
      return refuseAt(
        "test",
        `Pick a backend for a backend tool; leave it empty only for ${COMPOSITES.slice(0, -1).join(", ")} or ${COMPOSITES.at(-1)}.`,
      );
    }
    const automationId = text(f, "automationId");
    const userId = text(f, "userId");
    const subject = users.find((u) => u.id === userId)?.email ?? userId;
    const on = backend === null ? tool : `${titleOf(backend)} / ${tool}`;
    void act(
      async () => {
        const r = await post<DryRun>("/api/admin/mcp/policy/dry-run", {
          userId,
          clientKind: text(f, "clientKind"),
          ...(automationId !== "" && { automationId }),
          backend,
          tool,
          action: text(f, "action"),
          annotations:
            f.get("readOnlyHint") !== null ? { readOnlyHint: true } : {},
          version: "draft",
        });
        const verdict = r.decision === "allow" ? "Allowed" : "Denied";
        setDryRun({ ...r, sentence: `${verdict} for ${subject} on ${on}` });
        return null;
      },
      { reload: false, where: "test" },
    );
  }

  if (disconnected) {
    return (
      <main className="wide">
        <h1>MCP Grants</h1>
        <p role="alert">{NOT_CONNECTED}</p>
      </main>
    );
  }

  const listed = grants?.filter((g) => !isAllowListEntry(g)) ?? [];
  const allowList = grants?.filter(isAllowListEntry) ?? [];
  const locked = busy || running !== null;
  const backendOptions = (backends ?? []).map((b) => (
    <option key={b.id} value={b.id}>
      {b.title}
    </option>
  ));
  const kindOptions = CLIENT_KINDS.map((k) => (
    <option key={k} value={k}>
      {k}
    </option>
  ));
  const del = (g: Grant) => (
    <button
      type="button"
      className="secondary"
      aria-label={`Delete ${rowName(g)}`}
      disabled={busy}
      onClick={() => remove(g)}
    >
      Delete
    </button>
  );
  const reapply = versions.find((v) => v.status === "applied")?.version;
  const noBackends = !backends?.length;
  const synced = new Set(backends?.map((b) => b.id));
  const shadowing = backends?.filter((b) => b.sortsBeforeHelper) ?? [];
  const canaryLine =
    canary === null
      ? { role: "status" as const, text: "Not checked yet." }
      : canary === "off"
        ? { role: "status" as const, text: "Not configured on this server." }
        : canary && canaryOf(canary);

  return (
    <main className="wide">
      <h1>MCP Grants</h1>
      {errors.map((m) => (
        <p role="alert" key={m}>
          {m}
        </p>
      ))}
      {failureAt("page")}
      {gone.length > 0 && (
        <div role="alert">
          <p>
            Nothing was published. These grants name a backend that is no longer
            synced; remove them first:
          </p>
          <ul aria-label="Grants on missing backends">
            {gone.map((g) => (
              <li key={g.id}>{rowName(g)}</li>
            ))}
          </ul>
        </div>
      )}
      {warnings.map((m) => (
        <p role="alert" key={m}>
          {m}
        </p>
      ))}
      {notice !== null && <p role="status">{notice}</p>}
      {running !== null && <p role="status">Applying version {running}…</p>}
      {outcome !== null && <p role={outcome.role}>{outcome.text}</p>}

      {grants === null ? (
        errors.length === 0 && <p role="status">Loading</p>
      ) : (
        <>
          <h2>Grants</h2>
          <button
            type="button"
            className="secondary"
            disabled={locked}
            onClick={sync}
          >
            Sync backends
          </button>
          {shadowing.length > 0 && (
            <div role="alert">
              <p>
                These backends sort before the skills helper and could replace
                the org skills catalog for every member. Rename them:
              </p>
              <ul aria-label="Backends that sort before the skills helper">
                {shadowing.map((b) => (
                  <li key={b.id}>{b.id}</li>
                ))}
              </ul>
            </div>
          )}
          {backends?.length === 0 && (
            <p className="hint">
              No backends are synced yet, so Add is disabled until a sync.
            </p>
          )}
          {listed.length === 0 ? (
            <p>No grants yet</p>
          ) : (
            <ScrollTable label="Grants">
              <thead>
                <tr>
                  <th>Subject</th>
                  <th>Backend</th>
                  <th>Tool</th>
                  <th>Effect</th>
                  <th>Actions</th>
                  <th>Client</th>
                  <th>Added by</th>
                  <th>Row actions</th>
                </tr>
              </thead>
              <tbody>
                {listed.map((g) => (
                  <tr key={g.id}>
                    <td>
                      {g.subjectType === "all"
                        ? "everyone"
                        : `${g.subjectType} ${g.subjectEmail ?? g.subject}`}
                    </td>
                    <td>{titleOf(g.backend)}</td>
                    <td>{g.tool ?? "all tools"}</td>
                    <td>{g.effect}</td>
                    <td>{g.actions.join(", ")}</td>
                    <td>
                      {g.conditions.clientKind ?? "any"}
                      {g.conditions.readOnlyOnly && ", unless read-only"}
                    </td>
                    <td>{g.createdByEmail ?? g.createdBy}</td>
                    <td>
                      {/* A seeded row can only be re-seeded while its backend is synced. */}
                      {g.createdBy === "system" &&
                      (backends === null || synced.has(g.backend))
                        ? "Added automatically; re-added on the next backend sync"
                        : del(g)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </ScrollTable>
          )}
          <form
            aria-label="Add a grant"
            onSubmit={(e) => addGrant(e, "grant")}
            onReset={() => setEveryone(false)}
          >
            <fieldset>
              <legend>Add a grant</legend>
              <label>
                Subject
                <select
                  name="subjectType"
                  defaultValue="group"
                  onChange={(e) => setEveryone(e.target.value === "all")}
                >
                  <option value="group">Group</option>
                  <option value="user">User (email)</option>
                  <option value="all">Everyone</option>
                </select>
              </label>
              <label>
                Group name or user email
                <input name="subject" list="mcp-subjects" disabled={everyone} />
                <datalist id="mcp-subjects">
                  {users.map((u) => (
                    <option key={`u:${u.id}`} value={u.email} />
                  ))}
                  {groups.map((g) => (
                    <option key={`g:${g.name}`} value={g.name} />
                  ))}
                </datalist>
              </label>
              <label>
                Backend
                <select name="backend" required>
                  {backendOptions}
                </select>
              </label>
              <label>
                Tool (empty for every tool)
                <input name="tool" />
              </label>
              <label>
                Effect
                <select name="effect" defaultValue="permit">
                  <option value="permit">permit</option>
                  <option value="forbid">forbid</option>
                </select>
              </label>
              <fieldset>
                <legend>Actions</legend>
                <label>
                  <input
                    type="checkbox"
                    name="actions"
                    value="call"
                    defaultChecked
                  />
                  Call tools
                </label>
                <label>
                  <input type="checkbox" name="actions" value="read" />
                  Read (list) tools
                </label>
              </fieldset>
              <label>
                Client
                <select name="clientKind" defaultValue="">
                  <option value="">Any</option>
                  {kindOptions}
                </select>
              </label>
              <label>
                <input type="checkbox" name="readOnlyOnly" />
                Only tools that are not read-only (a forbid on automations)
              </label>
              {failureAt("grant")}
              <button type="submit" disabled={busy || noBackends}>
                Add grant
              </button>
            </fieldset>
          </form>
          <h2>Automation allow-list</h2>
          <p className="hint">
            An entry only exempts a tool from the automation guardrail. It
            grants nothing: the automation's owner still needs a user or group
            grant.
          </p>
          {allowList.length > 0 && (
            <ul aria-label="Automation allow-list">
              {allowList.map((g) => (
                <li key={g.id}>
                  {target(g)} {del(g)}
                </li>
              ))}
            </ul>
          )}
          <form
            aria-label="Add to the automation allow-list"
            onSubmit={(e) => addGrant(e, "allow")}
          >
            <fieldset>
              <legend>Add to the automation allow-list</legend>
              <input type="hidden" name="subjectType" value="all" />
              <input type="hidden" name="effect" value="permit" />
              <input type="hidden" name="actions" value="call" />
              <input type="hidden" name="clientKind" value="automation" />
              <label>
                Backend
                <select name="backend" required>
                  {backendOptions}
                </select>
              </label>
              <label>
                Tool (empty for every tool)
                <input name="tool" />
              </label>
              {failureAt("allow")}
              <button
                type="submit"
                className="secondary"
                disabled={busy || noBackends}
              >
                Add to allow-list
              </button>
            </fieldset>
          </form>
          <h2>Publish</h2>
          <p className="hint">
            Publishing {RESTARTS} {BATCHED}
          </p>
          <button type="button" disabled={busy} onClick={showPreview}>
            Preview
          </button>{" "}
          <button type="button" disabled={locked} onClick={publish}>
            Publish
          </button>
          {preview !== null && (
            <section aria-label="Preview">
              <p>
                {preview.valid
                  ? "The draft policy parses."
                  : `The draft cannot be published: ${preview.errors.join("; ")}`}
              </p>
              <section aria-label="Added policies">
                <h3>Added against the applied version</h3>
                <pre>{preview.diff.added.join("\n") || "None"}</pre>
              </section>
              <section aria-label="Removed policies">
                <h3>Removed</h3>
                <pre>{preview.diff.removed.join("\n") || "None"}</pre>
              </section>
              <details>
                <summary>Full draft policy</summary>
                <pre>{preview.cedar}</pre>
              </details>
            </section>
          )}
          {canaryLine && (
            <section aria-label="Skills catalog check">
              <h2>Skills catalog check</h2>
              <p role={canaryLine.role}>{canaryLine.text}</p>
            </section>
          )}
          <h2>Versions</h2>
          <ScrollTable label="Policy versions">
            <thead>
              <tr>
                <th>Version</th>
                <th>Status</th>
                <th>Error</th>
                <th>Created</th>
                <th>Applied</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {versions.map((v) => (
                <tr key={v.version}>
                  <td>{v.version}</td>
                  <td>{v.status}</td>
                  <td>{v.error ?? ""}</td>
                  <td>
                    {when(v.createdAt)} by {v.createdByEmail ?? v.createdBy}
                  </td>
                  <td>{when(v.appliedAt)}</td>
                  <td>
                    {(v.status === "superseded" ||
                      v.status === "rolled_back") && (
                      <button
                        type="button"
                        className="secondary"
                        aria-label={`Roll back to version ${v.version}`}
                        disabled={locked}
                        onClick={() => applyStored(v.version, "Roll back to")}
                      >
                        Roll back
                      </button>
                    )}
                    {v.version === reapply && (
                      <button
                        type="button"
                        className="secondary"
                        aria-label={`Re-apply version ${v.version}`}
                        disabled={locked}
                        onClick={() => applyStored(v.version, "Re-apply")}
                      >
                        Re-apply
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </ScrollTable>
          <form aria-label="Test as user" onSubmit={testAsUser}>
            <fieldset>
              <legend>Test as user</legend>
              <p className="hint">
                Runs against the draft (the grants as listed).{" "}
                {COMPOSITES.join(", ")} are always allowed for every member;
                test them with no backend.
              </p>
              <label>
                User
                <select name="userId" required>
                  {users.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.email}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Client
                <select name="clientKind" defaultValue="desktop">
                  {kindOptions}
                </select>
              </label>
              <label>
                Automation (automation only)
                <select name="automationId" defaultValue="">
                  <option value="">None</option>
                  {automations.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Backend
                <select name="backend" defaultValue="">
                  <option value="">None (a composite tool)</option>
                  {backendOptions}
                </select>
              </label>
              <label>
                Tool
                <input name="tool" required />
              </label>
              <label>
                Action
                <select name="action" defaultValue="call">
                  <option value="call">call</option>
                  <option value="read">read</option>
                </select>
              </label>
              <label>
                <input type="checkbox" name="readOnlyHint" />
                The tool says it is read-only
              </label>
              {failureAt("test")}
              <button type="submit" disabled={busy}>
                Test
              </button>
              {dryRun !== null && (
                <>
                  <p>
                    <output>{dryRun.sentence}</output>
                  </p>
                  <p className="hint">
                    Decision {dryRun.decision}; policies{" "}
                    {dryRun.policyIds.join(", ") || "none"}
                  </p>
                </>
              )}
            </fieldset>
          </form>
        </>
      )}
    </main>
  );
}
