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

// The JSON of P4's ProviderAdminView and UpstreamConnectionAdminView (`upstream/admin.ts`).
type Provider = {
  id: string;
  displayName: string;
  kind: "static" | "mcp_dcr";
  enabled: boolean;
  scopes: string[];
  defaultScopes: string[];
  scopesOverridden: boolean;
  scopesEditable: boolean;
  allowedScopes: string[] | null;
  requiredScopes: string[];
  defaultChangedSinceOverride: boolean;
  clientConfigured: boolean;
  dcrRegisteredAt: string | null;
};
type Connection = {
  id: string;
  userId: string;
  userEmail: string;
  provider: string;
  status: "connected" | "reconnect_required" | "revoked";
  externalAccountLabel: string | null;
  scopes: string[];
  allowAutomations: boolean;
  connectedAt: string;
  accessExpiresAt: string | null;
  refreshExpiresAt: string | null;
  lastUsedAt: string | null;
  lastError: string | null;
};

const STEP: Record<string, string> = {
  microsoft:
    "Add the new permissions to the Entra app registration and grant admin consent first.",
  google:
    "Add the new scopes to the OAuth consent screen in the Google Cloud console, and finish Google's verification for restricted scopes, first.",
  slack: "Add the new scopes to the Slack app's user token scopes first.",
};
const SLACK_ADDITIVE =
  "Slack scopes are additive: a removal is enforced only by revoking each Slack connection.";
const KEPT =
  "Existing connections keep the removed scopes until each user reconnects.";

const TEXT: Record<string, string> = {
  registration_failed: "Registration with the provider failed",
  not_found: "Not found; it may have been removed",
};

// A connection's scopes are what the token response returned, so compare loosely.
// A response without `scope` stores none: that is unknown, not missing everything.
const IGNORED = new Set(["openid", "profile", "email", "offline_access"]);
const norm = (s: string) => {
  const l = s.toLowerCase().replace(/^https:\/\/graph\.microsoft\.com\//, "");
  return l === "https://www.googleapis.com/auth/userinfo.email" ? "email" : l;
};
const missingScopes = (p: Provider, c: Connection) => {
  if (c.scopes.length === 0) return [];
  const granted = new Set(c.scopes.map(norm));
  return p.scopes.map(norm).filter((s) => !IGNORED.has(s) && !granted.has(s));
};

const minus = (a: string[], b: string[]) => a.filter((s) => !b.includes(s));
type Diff = { added: string[]; removed: string[] };
const diff = (p: Provider, next: string[]): Diff => ({
  added: minus(next, p.scopes),
  removed: minus(p.scopes, next),
});

/** The editor's list; a required box is disabled, so it is added here rather than submitted. */
function draftOf(p: Provider, data: FormData): string[] {
  if (p.allowedScopes !== null) {
    const checked = new Set(data.getAll("scope").map(String));
    return p.allowedScopes.filter(
      (s) => checked.has(s) || p.requiredScopes.includes(s),
    );
  }
  const raw = String(data.get("scopes") ?? "").split(/[\s,]+/);
  return [...new Set(raw.filter((s) => s !== ""))];
}

/** The confirm text for a scope change, or null when nothing changes. */
function scopeChange(
  p: Provider,
  { added, removed }: Diff,
  requireReconnect: boolean,
): string | null {
  if (added.length === 0 && removed.length === 0) return null;
  return [
    `Change the ${p.displayName} scopes?`,
    added.length > 0 && `Added: ${added.join(", ")}`,
    removed.length > 0 && `Removed: ${removed.join(", ")}`,
    added.length > 0 &&
      (p.kind === "mcp_dcr"
        ? `${p.displayName} registers by DCR, so there is no console step.`
        : `${STEP[p.id]} Until it is done, every sign-in to ${p.displayName} fails.`),
    removed.length > 0 && p.id === "slack" && SLACK_ADDITIVE,
    requireReconnect
      ? `Every connected ${p.displayName} user moves to Reconnect required and must connect again.`
      : removed.length > 0 && p.id !== "slack" && KEPT,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Upstream connections: providers (enable, DCR register, test, scopes) and each user's connection. */
export function Upstream() {
  const [providers, setProviders] = useState<Provider[] | null>(null);
  const [connections, setConnections] = useState<Connection[] | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const editorHeading = useId();

  // Only the newest load may write state; an older answer arriving late is dropped.
  const latest = useRef(0);
  const load = useCallback(async () => {
    const mine = ++latest.current;
    const [p, c] = await Promise.allSettled([
      api<{ providers: Provider[] }>("/api/admin/upstream-providers"),
      api<{ connections: Connection[] }>("/api/admin/upstream-connections"),
    ]);
    if (mine !== latest.current) return;
    setErrors(
      [p, c].flatMap((r) =>
        r.status === "rejected" ? [errorText(r.reason, TEXT)] : [],
      ),
    );
    if (p.status === "fulfilled") setProviders(p.value.providers);
    if (c.status === "fulfilled") setConnections(c.value.connections);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const { heading, opener } = useEditorFocus(editing);

  // Runs one write, then reloads unless told not to. An editor action's error shows inside the editor.
  async function act(
    fn: () => Promise<string>,
    { reload = true, inEditor = false } = {},
  ) {
    setBusy(true);
    setNotice(null);
    setError(null);
    setEditorError(null);
    try {
      setNotice(await fn());
      if (reload) await load();
    } catch (e) {
      (inEditor ? setEditorError : setError)(errorText(e, TEXT));
    } finally {
      setBusy(false);
    }
  }

  const patchProvider = (p: Provider, body: object) =>
    api(`/api/admin/upstream-providers/${encodeURIComponent(p.id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });

  /** scopes null resets to the default. */
  function setScopes(
    p: Provider,
    scopes: string[] | null,
    requireReconnect = false,
    change = diff(p, scopes ?? p.defaultScopes),
  ) {
    const ask = scopeChange(p, change, requireReconnect);
    if (ask !== null && !window.confirm(ask)) return;
    void act(
      async () => {
        await patchProvider(p, {
          scopes,
          ...(requireReconnect && { requireReconnect }),
        });
        setEditing(null);
        return scopes === null
          ? `${p.displayName} scopes reset to the default.`
          : `${p.displayName} scopes saved.`;
      },
      { inEditor: editing === p.id },
    );
  }

  function saveScopes(e: FormEvent<HTMLFormElement>, p: Provider) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const next = draftOf(p, data);
    if (next.length === 0) return setEditorError("Enter at least one scope");
    const change = diff(p, next);
    if (change.added.length === 0 && change.removed.length === 0)
      return setEditorError("No scope changed");
    setScopes(
      p,
      next,
      change.removed.length > 0 && data.get("requireReconnect") === "on",
      change,
    );
  }

  function register(p: Provider, force: boolean) {
    if (
      force &&
      !window.confirm(
        `Register ${p.displayName} again? Every user connected to ${p.displayName} must reconnect: their connections move to Reconnect required.`,
      )
    )
      return;
    void act(
      async () => {
        try {
          await post(
            `/api/admin/upstream-providers/${encodeURIComponent(p.id)}/register${force ? "?force=1" : ""}`,
            {},
          );
        } catch (e) {
          if (e instanceof ApiError && e.code === "already_registered") {
            setConflict(p.id);
            return `${p.displayName} already has a registered client.`;
          }
          throw e;
        }
        setConflict(null);
        await load();
        return `${p.displayName} registered.`;
      },
      { reload: false },
    );
  }

  function test(p: Provider) {
    void act(
      async () => {
        const r = await post<{ ok: boolean; detail: string }>(
          `/api/admin/upstream-providers/${encodeURIComponent(p.id)}/test`,
          {},
        );
        if (!r.ok) throw new Error(`${p.displayName} test failed: ${r.detail}`);
        return `${p.displayName} test passed: ${r.detail}`;
      },
      { reload: false },
    );
  }

  function revoke(c: Connection, name: string) {
    if (
      !window.confirm(
        `Revoke the ${name} connection for ${c.userEmail}? Its tokens are deleted here and revoked at ${name} where ${name} supports it. They must connect again to use ${name} tools.`,
      )
    )
      return;
    void act(async () => {
      await api(`/api/admin/upstream-connections/${encodeURIComponent(c.id)}`, {
        method: "DELETE",
      });
      return `Revoked ${name} for ${c.userEmail}.`;
    });
  }

  function openEditor(control: HTMLElement, p: Provider) {
    opener.current = control;
    setEditorError(null);
    setRemoving(false);
    setEditing(p.id);
  }

  const editingProvider = providers?.find((p) => p.id === editing) ?? null;

  return (
    <main className="wide">
      <h1>Upstream connections</h1>
      {[...new Set(errors)].map((e) => (
        <p role="alert" key={e}>
          {e}
        </p>
      ))}
      {error !== null && <p role="alert">{error}</p>}
      {notice !== null && <p role="status">{notice}</p>}

      {providers === null ? (
        errors.length === 0 && <p role="status">Loading</p>
      ) : providers.length === 0 ? (
        <p>No upstream providers on this server</p>
      ) : (
        <>
          <h2>Providers</h2>
          <table aria-label="Providers">
            <thead>
              <tr>
                <th>Provider</th>
                <th>Status</th>
                <th>Client</th>
                <th>Scopes</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {providers.map((p) => (
                <tr key={p.id}>
                  <td>{p.displayName}</td>
                  <td>{p.enabled ? "On" : "Off"}</td>
                  <td>
                    {p.kind === "mcp_dcr"
                      ? p.clientConfigured
                        ? `Registered ${when(p.dcrRegisteredAt)}`
                        : "Not registered"
                      : p.clientConfigured
                        ? "Configured"
                        : "Not configured"}
                  </td>
                  <td>
                    {!p.scopesEditable ? (
                      <>
                        {p.scopes.join(", ") || "None"}{" "}
                        <span className="hint">Not editable</span>
                      </>
                    ) : (
                      <>
                        {p.scopes.length} scopes
                        {p.scopesOverridden && ", overridden"}
                      </>
                    )}
                    {p.defaultChangedSinceOverride && (
                      <p className="warning">
                        Default changed since the override{" "}
                        <button
                          type="button"
                          className="secondary"
                          aria-label={`Use new default for ${p.displayName}`}
                          disabled={busy}
                          onClick={() => setScopes(p, null)}
                        >
                          Use new default
                        </button>{" "}
                        <button
                          type="button"
                          className="secondary"
                          aria-label={`Keep mine for ${p.displayName}`}
                          disabled={busy}
                          onClick={() => setScopes(p, p.scopes)}
                        >
                          Keep mine
                        </button>
                      </p>
                    )}
                  </td>
                  <td>
                    <button
                      type="button"
                      className="secondary"
                      aria-label={`${p.enabled ? "Turn off" : "Enable"} ${p.displayName}`}
                      disabled={busy}
                      onClick={() =>
                        act(async () => {
                          await patchProvider(p, { enabled: !p.enabled });
                          return `${p.displayName} turned ${p.enabled ? "off" : "on"}.`;
                        })
                      }
                    >
                      {p.enabled ? "Turn off" : "Enable"}
                    </button>
                    {p.kind === "mcp_dcr" && (
                      <button
                        type="button"
                        className="secondary"
                        aria-label={`Register ${p.displayName}`}
                        disabled={busy}
                        onClick={() => register(p, false)}
                      >
                        Register
                      </button>
                    )}
                    {conflict === p.id && (
                      <button
                        type="button"
                        className="secondary"
                        aria-label={`Register ${p.displayName} again`}
                        disabled={busy}
                        onClick={() => register(p, true)}
                      >
                        Register again
                      </button>
                    )}
                    <button
                      type="button"
                      className="secondary"
                      aria-label={`Test ${p.displayName}`}
                      disabled={busy}
                      onClick={() => test(p)}
                    >
                      Test
                    </button>
                    {p.scopesEditable && (
                      <button
                        type="button"
                        className="secondary"
                        aria-label={`Edit scopes for ${p.displayName}`}
                        disabled={busy}
                        onClick={(e) => openEditor(e.currentTarget, p)}
                      >
                        Edit scopes
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {editingProvider !== null && (
            <form
              key={editingProvider.id}
              aria-labelledby={editorHeading}
              onSubmit={(e) => saveScopes(e, editingProvider)}
              onInput={(e) =>
                setRemoving(
                  minus(
                    editingProvider.scopes,
                    draftOf(editingProvider, new FormData(e.currentTarget)),
                  ).length > 0,
                )
              }
            >
              <h2 id={editorHeading} ref={heading} tabIndex={-1}>
                Scopes for {editingProvider.displayName}
              </h2>
              <fieldset>
                <legend>Scopes</legend>
                {editingProvider.allowedScopes !== null ? (
                  <ul className="scopes">
                    {editingProvider.allowedScopes.map((s) => (
                      <li key={s}>
                        <label className="check">
                          <input
                            type="checkbox"
                            name="scope"
                            value={s}
                            disabled={editingProvider.requiredScopes.includes(
                              s,
                            )}
                            defaultChecked={
                              editingProvider.scopes.includes(s) ||
                              editingProvider.requiredScopes.includes(s)
                            }
                          />
                          {s}
                        </label>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <label>
                    One scope per line
                    <textarea
                      name="scopes"
                      rows={Math.min(12, editingProvider.scopes.length + 2)}
                      defaultValue={editingProvider.scopes.join("\n")}
                    />
                  </label>
                )}
              </fieldset>
              {removing && (
                <label className="check">
                  <input type="checkbox" name="requireReconnect" />
                  Require reconnect: every connected{" "}
                  {editingProvider.displayName} user moves to Reconnect required
                  {editingProvider.id === "slack"
                    ? " (Slack keeps granted scopes across a reconnect; only a revoke drops them)"
                    : ", so no token keeps a removed scope"}
                </label>
              )}
              {editorError !== null && <p role="alert">{editorError}</p>}
              <button type="submit" disabled={busy}>
                Save scopes
              </button>
              <button
                type="button"
                className="secondary"
                disabled={busy || !editingProvider.scopesOverridden}
                onClick={() => setScopes(editingProvider, null)}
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

          <h2>Connections</h2>
          {connections === null ? null : connections.length === 0 ? (
            <p>No one has connected an upstream account yet</p>
          ) : (
            <table aria-label="Connections">
              <thead>
                <tr>
                  <th>User</th>
                  <th>Provider</th>
                  <th>Account</th>
                  <th>Status</th>
                  <th>Connected</th>
                  <th>Access expires</th>
                  <th>Refresh expires</th>
                  <th>Last used</th>
                  <th>Last error</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {connections.map((c) => {
                  const p = providers.find((x) => x.id === c.provider);
                  const name = p?.displayName ?? c.provider;
                  const stale =
                    c.status === "connected" &&
                    p !== undefined &&
                    missingScopes(p, c).length > 0;
                  return (
                    <tr key={c.id}>
                      <td>{c.userEmail}</td>
                      <td>{name}</td>
                      <td>{c.externalAccountLabel ?? "—"}</td>
                      <td>
                        {c.status === "reconnect_required" ? (
                          <strong className="error">Reconnect required</strong>
                        ) : c.status === "revoked" ? (
                          "Revoked"
                        ) : (
                          <>
                            Connected
                            {stale && (
                              <>
                                {" "}
                                <strong className="error">
                                  Reconnect for new permissions
                                </strong>
                              </>
                            )}
                          </>
                        )}
                      </td>
                      <td>{when(c.connectedAt)}</td>
                      <td>{when(c.accessExpiresAt)}</td>
                      <td>{when(c.refreshExpiresAt)}</td>
                      <td>{when(c.lastUsedAt)}</td>
                      <td>{c.lastError ?? "—"}</td>
                      <td>
                        {c.status !== "revoked" && (
                          <button
                            type="button"
                            className="secondary"
                            aria-label={`Revoke ${name} for ${c.userEmail}`}
                            disabled={busy}
                            onClick={() => revoke(c, name)}
                          >
                            Revoke
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </>
      )}
    </main>
  );
}
