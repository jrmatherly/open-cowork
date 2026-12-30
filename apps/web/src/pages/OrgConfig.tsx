import {
  type FormEvent,
  type MouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { errorText, useEditorFocus, when } from "../api/admin";
import { ApiError, api, post, send } from "../api/client";
import { askKey, askKeysOf, isObj, withAsk, withoutAsk } from "./ask-tools";
import { ScrollTable } from "./ScrollTable";

// The JSON of core's OrgConfigVersion and the server's 422 details.
type Version = {
  version: number;
  published: boolean;
  createdBy: string;
  createdByEmail: string | null;
  createdAt: string;
  publishedAt: string | null;
};
type Stored = { version: number; config: object };
type Detail = { path: string; message: string };
type Where = "editor" | "ask" | "versions";
type Backend = { id: string; title: string };
type Problem = { where: Where; text: string; details: Detail[] };
type View = { version: number } & (
  | { config: object }
  | { error: string }
  | { loading: true }
);

const TEXT: Record<string, string> = {
  invalid_config: "The org config breaks these rules:",
  upstream_unavailable: "The model service did not answer; try again",
  no_model_keys:
    "No model list yet: no one holds a model key. Set a default budget on Model keys & Budgets, then connect once from the desktop app or /cli to get a key.",
};

const pretty = (config: object) => JSON.stringify(config, null, 2);

/** The editor's text as a config object, or why it is not one. */
function parseConfig(text: string): object | string {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    return `Not valid JSON: ${(e as Error).message}`;
  }
  return isObj(v) ? v : "The config must be a JSON object";
}

function problemOf(where: Where, e: unknown): Problem {
  const body = e instanceof ApiError ? (e.body as { details?: unknown }) : null;
  const details = Array.isArray(body?.details)
    ? (body.details as Detail[])
    : [];
  return { where, text: errorText(e, TEXT), details };
}

type DiffLine = { mark: " " | "-" | "+"; line: string };

/**
 * The lines around the one changed region: common head and tail kept, the
 * middle shown as removed then added.
 * shortcut: two far-apart edits show as one block; switch to an LCS diff if admins find that confusing.
 */
function lineDiff(a: string[], b: string[]): DiffLine[] {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0;
  while (
    e < a.length - s &&
    e < b.length - s &&
    a[a.length - 1 - e] === b[b.length - 1 - e]
  ) {
    e++;
  }
  const tag = (mark: DiffLine["mark"]) => (line: string) => ({ mark, line });
  return [
    ...a.slice(0, s).map(tag(" ")),
    ...a.slice(s, a.length - e).map(tag("-")),
    ...b.slice(s, b.length - e).map(tag("+")),
    ...a.slice(a.length - e).map(tag(" ")),
  ];
}

const lines = (config: object) => pretty(config).split("\n");

function ProblemAlert({ p, where }: { p: Problem | null; where: Where }) {
  if (p?.where !== where) return null;
  return (
    <div role="alert">
      <p>{p.text}</p>
      {p.details.length > 0 && (
        <ul>
          {p.details.map((d) => (
            <li key={`${d.path} ${d.message}`}>
              {d.path}: {d.message}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Org config: a JSON editor, drafts, publish and rollback, and a diff of any version against the published one. */
export function OrgConfig() {
  const [versions, setVersions] = useState<Version[] | null>(null);
  const [published, setPublished] = useState<Stored | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // The textarea is uncontrolled; a new key with new text replaces what is typed.
  const [initial, setInitial] = useState({ key: 0, text: "" });
  // What the textarea holds now, for the ask list.
  const [draft, setDraft] = useState("");
  const fill = useCallback((text: string) => {
    setInitial((i) => ({ key: i.key + 1, text }));
    setDraft(text);
  }, []);
  // null until the read ends; empty when it failed or nothing is synced, and the id is typed instead.
  const [backends, setBackends] = useState<Backend[] | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<View | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const filled = useRef(false);
  // Versions are immutable, so a config fetched once is never fetched again.
  const configs = useRef(new Map<number, object>());
  const { heading, opener } = useEditorFocus(view?.version ?? null);

  // Only the newest load may write state; an older answer arriving late is dropped.
  const latest = useRef(0);
  const fetchVersion = useCallback(async (v: number): Promise<Stored> => {
    const known = configs.current.get(v);
    if (known !== undefined) return { version: v, config: known };
    const stored = await api<Stored>(`/api/admin/org-config/versions/${v}`);
    configs.current.set(v, stored.config);
    return stored;
  }, []);

  const load = useCallback(async () => {
    const mine = ++latest.current;
    let list: Version[];
    try {
      list = (
        await api<{ versions: Version[] }>("/api/admin/org-config/versions")
      ).versions;
    } catch (e) {
      if (mine === latest.current) setLoadError(errorText(e, TEXT));
      return;
    }
    const pub = list.find((v) => v.published);
    let stored: Stored | null = null;
    let failed: string | null = null;
    if (pub !== undefined) {
      try {
        stored = await fetchVersion(pub.version);
      } catch (e) {
        failed = `The published version did not load: ${errorText(e, TEXT)}`;
      }
    }
    if (mine !== latest.current) return;
    setVersions(list);
    setPublished(stored);
    setLoadError(failed);
    // The editor starts from the published config once, never over what was typed.
    if (!filled.current && failed === null) {
      filled.current = true;
      if (stored !== null && !area.current?.value) {
        fill(pretty(stored.config));
      }
    }
  }, [fetchVersion, fill]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    api<{ backends: Backend[] }>("/api/admin/mcp/backends").then(
      (r) => setBackends(r.backends),
      () => setBackends([]),
    );
  }, []);

  /** Runs one action; reloads only when `changed` was called, so a refused or read-only action keeps the list. */
  async function run(
    where: Where,
    fn: (changed: () => void) => Promise<string | null>,
  ) {
    setBusy(true);
    setNotice(null);
    setProblem(null);
    let changed = false;
    try {
      setNotice(
        await fn(() => {
          changed = true;
        }),
      );
    } catch (e) {
      setProblem(problemOf(where, e));
    } finally {
      if (changed) await load();
      setBusy(false);
    }
  }

  const parsed = () => parseConfig(area.current?.value ?? "");

  /** The parsed editor text, or null after showing why there is none. */
  function input(): object | null {
    const config = parsed();
    if (typeof config === "object") return config;
    setNotice(null);
    setProblem({ where: "editor", text: config, details: [] });
    return null;
  }

  const publishedVersion = versions?.find((v) => v.published)?.version;
  const replaces = (what: string) =>
    `${what}? ${
      publishedVersion === undefined
        ? "It becomes"
        : `It replaces version ${publishedVersion} as`
    } the org config CLI users and workspaces load.`;

  const checkRules = (config: object) =>
    send("/api/admin/org-config/validate", {
      method: "POST",
      body: JSON.stringify({ config }),
    });
  const saveDraft = (config: object) =>
    post<{ version: number }>("/api/admin/org-config/versions", { config });
  const publishVersion = (v: number) =>
    send(`/api/admin/org-config/versions/${v}/publish`, { method: "POST" });

  function validate() {
    const config = input();
    if (config === null) return;
    void run("editor", async () => {
      await checkRules(config);
      return "The org config passes the rules.";
    });
  }

  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const config = input();
    if (config === null) return;
    void run("editor", async (changed) => {
      const { version } = await saveDraft(config);
      changed();
      return `Saved version ${version}. It is not published.`;
    });
  }

  function saveAndPublish() {
    const config = input();
    if (config === null) return;
    void run("editor", async (changed) => {
      // Checked first, so the admin never confirms and then gets a 422.
      await checkRules(config);
      if (
        !window.confirm(
          replaces("Save this config as a new version and publish it"),
        )
      ) {
        return null;
      }
      const { version } = await saveDraft(config);
      changed();
      setNotice(`Saved version ${version}.`);
      await publishVersion(version);
      return `Version ${version} is published.`;
    });
  }

  function rollback(v: number) {
    if (!window.confirm(replaces(`Publish version ${v}`))) return;
    void run("versions", async (changed) => {
      await publishVersion(v);
      changed();
      return `Version ${v} is published.`;
    });
  }

  function seed() {
    const typed = area.current?.value.trim() ?? "";
    if (
      typed !== "" &&
      !window.confirm("Replace the editor text with the seed?")
    ) {
      return;
    }
    void run("editor", async () => {
      const { config } = await post<{ config: object }>(
        "/api/admin/org-config/seed",
        {},
      );
      fill(pretty(config));
      return "Seeded from the offered models. Nothing is saved until you save it.";
    });
  }

  const refuseAsk = (text: string) => {
    setNotice(null);
    setProblem({ where: "ask", text, details: [] });
  };

  /** Writes the config into the editor in place, so `initial` still tells an edited editor from an untouched one. */
  function edit(config: object, done: string) {
    const text = pretty(config);
    if (area.current !== null) area.current.value = text;
    setDraft(text);
    setProblem(null);
    setNotice(`${done} Nothing is saved until you save it.`);
  }

  function addAsk(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    const typed = (name: string) => String(f.get(name) ?? "").trim();
    const key = askKey(typed("backend"), typed("tool") || null);
    // With nothing published, an empty editor starts a config. Otherwise it may hide one that did not load.
    const fresh = versions !== null && publishedVersion === undefined;
    const typedText = area.current?.value ?? "";
    if (!fresh && published === null && typedText.trim() === "") {
      return refuseAsk(
        "The published config did not load. Reload the page first.",
      );
    }
    const config = parseConfig(
      fresh && typedText.trim() === "" ? "{}" : typedText,
    );
    if (typeof config === "string") return refuseAsk("Fix the JSON first.");
    const next = withAsk(config, key);
    if (next === null) {
      return refuseAsk(
        "Edit permission in the JSON: it is set for every tool.",
      );
    }
    if (next === config) {
      return refuseAsk(
        `Nothing was added: a deny in the JSON overlaps ${key}, and an ask could undo it.`,
      );
    }
    edit(next, `${key} is set to ask in the editor.`);
    (form.elements.namedItem("tool") as HTMLInputElement).value = "";
  }

  const askLegend = useRef<HTMLLegendElement>(null);
  function removeAsk(key: string) {
    const config = parsed();
    if (typeof config === "string") return refuseAsk("Fix the JSON first.");
    edit(withoutAsk(config, key), `Removed the ask on ${key} in the editor.`);
    // The pressed button is about to go, and focus with it.
    askLegend.current?.focus();
  }

  const latestView = useRef(0);
  async function show(v: number, e: MouseEvent<HTMLButtonElement>) {
    opener.current = e.currentTarget;
    const mine = ++latestView.current;
    setView({ version: v, loading: true });
    try {
      const stored = await fetchVersion(v);
      if (mine === latestView.current) setView(stored);
    } catch (err) {
      if (mine === latestView.current) {
        setView({ version: v, error: errorText(err, TEXT) });
      }
    }
  }

  // Only Open in editor moves focus; load and seed leave it where the admin is.
  const focusNext = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: initial.key is the trigger; the remounted editor is read through the ref.
  useEffect(() => {
    if (!focusNext.current) return;
    focusNext.current = false;
    area.current?.focus();
  }, [initial.key]);

  function openInEditor(v: number, config: object) {
    if (
      (area.current?.value ?? "") !== initial.text &&
      !window.confirm(`Replace the editor text with version ${v}?`)
    ) {
      return;
    }
    focusNext.current = true;
    setProblem(null);
    setNotice(null);
    fill(pretty(config));
  }

  function close() {
    latestView.current += 1;
    setView(null);
  }

  const diff = useMemo(
    () =>
      view !== null && "config" in view
        ? lineDiff(
            published === null ? [] : lines(published.config),
            lines(view.config),
          )
        : [],
    [view, published],
  );

  const asks = useMemo(() => {
    const config = parseConfig(draft);
    return typeof config === "string" ? [] : askKeysOf(config);
  }, [draft]);

  return (
    <main className="wide">
      <h1>Org config</h1>
      {loadError !== null && <p role="alert">{loadError}</p>}
      {notice !== null && <p role="status">{notice}</p>}
      {versions === null ? (
        loadError === null && <p role="status">Loading</p>
      ) : (
        <>
          <form aria-label="Org config editor" onSubmit={save}>
            <fieldset>
              <legend>Org config editor</legend>
              <p className="hint">
                OpenCode config JSON, checked against an allow-list: the
                ocw-llms model list, default models, agents, commands,
                permissions set to ask or deny, instructions URLs on this
                server, and a few settings. No MCP entries, plugins, local
                commands, other providers or {"{env:…}"}. The server adds the
                model provider's address and key, and the tools MCP entry when
                MCP is enabled, for each user, and always sets enabled_providers
                to ocw-llms, so a published enabled_providers has no effect. A
                published model (for example ocw-llms/claude-haiku-5-5) is also
                the desktop app's default for new chats (desktops on the v2
                engine), unless a workspace has its own default.
              </p>
              <ProblemAlert p={problem} where="editor" />
              <label>
                Config
                <textarea
                  key={initial.key}
                  ref={area}
                  name="config"
                  rows={20}
                  spellCheck={false}
                  defaultValue={initial.text}
                  onInput={(e) => setDraft(e.currentTarget.value)}
                />
              </label>
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={validate}
              >
                Validate
              </button>{" "}
              <button type="submit" disabled={busy}>
                Save draft
              </button>{" "}
              <button type="button" disabled={busy} onClick={saveAndPublish}>
                Publish
              </button>
              {versions.length === 0 && (
                <>
                  {" "}
                  <button
                    type="button"
                    className="secondary"
                    disabled={busy}
                    onClick={seed}
                  >
                    Seed from the offered models
                  </button>
                </>
              )}
            </fieldset>
          </form>
          <form aria-label="Ask before these tools" onSubmit={addAsk}>
            <fieldset>
              <legend ref={askLegend} tabIndex={-1}>
                Ask before these tools
              </legend>
              <p className="hint">
                Members are asked before these tools run, in the OpenCode CLI,
                in browser workspaces and in the desktop app. In the CLI this is
                the default, and a member can turn it off. In a workspace, a
                member's own config can't turn it off. A desktop app gets the
                rules the next time it starts, and puts them back if its config
                file is edited. Automations in the cloud never receive these
                rules; one on a member's computer does, as the desktop app
                there. To block a tool, use MCP Grants. This form edits the JSON
                above; save or publish it there.
              </p>
              {asks.length > 0 && (
                <ul className="activity" aria-label="Tools that ask first">
                  {asks.map((key) => (
                    <li key={key}>
                      <code>{key}</code>{" "}
                      <button
                        type="button"
                        className="secondary"
                        aria-label={`Remove ${key}`}
                        disabled={busy}
                        onClick={() => removeAsk(key)}
                      >
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {backends?.length === 0 ? (
                <label>
                  Backend id
                  <input
                    name="backend"
                    required
                    pattern="[^*?\s]+"
                    title="The backend's id, with no spaces or wildcards"
                  />
                </label>
              ) : (
                <label>
                  Backend
                  <select name="backend" required>
                    {backends === null && <option value="">Loading</option>}
                    {backends?.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.title}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label>
                Tool (empty for every tool)
                <input
                  name="tool"
                  pattern="[^*?\s]*"
                  title="One tool's name, with no spaces or wildcards"
                  aria-describedby="ask-tool-hint"
                />
              </label>
              <p className="hint" id="ask-tool-hint">
                Use the tool's own name, in exact case. For{" "}
                <code>tools_github_create_issue</code>, type{" "}
                <code>create_issue</code>.
              </p>
              <ProblemAlert p={problem} where="ask" />
              <button type="submit" disabled={busy}>
                Add
              </button>
            </fieldset>
          </form>
          <section aria-label="Versions">
            <h2>Versions</h2>
            <ProblemAlert p={problem} where="versions" />
            {versions.length === 0 ? (
              <p>No versions yet</p>
            ) : (
              <ScrollTable label="Org config versions">
                <thead>
                  <tr>
                    <th>Version</th>
                    <th>State</th>
                    <th>Created</th>
                    <th>Last published</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {versions.map((v) => (
                    <tr key={v.version}>
                      <td>{v.version}</td>
                      <td>{v.published ? "Published" : "Draft"}</td>
                      <td>
                        {when(v.createdAt)} by {v.createdByEmail ?? v.createdBy}
                      </td>
                      <td>{when(v.publishedAt)}</td>
                      <td>
                        <button
                          type="button"
                          className="secondary"
                          aria-label={`View: version ${v.version}`}
                          onClick={(e) => void show(v.version, e)}
                        >
                          View
                        </button>
                        {!v.published && (
                          <>
                            {" "}
                            <button
                              type="button"
                              className="secondary"
                              aria-label={`Publish this version: version ${v.version}`}
                              disabled={busy}
                              onClick={() => rollback(v.version)}
                            >
                              Publish this version
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </ScrollTable>
            )}
          </section>
          {view !== null && (
            <section aria-label={`Version ${view.version}`}>
              <h2 ref={heading} tabIndex={-1}>
                Version {view.version}
              </h2>
              {"loading" in view && <p role="status">Loading</p>}
              {"error" in view && <p role="alert">{view.error}</p>}
              {"config" in view &&
                (view.version === published?.version ? (
                  <>
                    <p>This is the published version.</p>
                    <pre>{pretty(view.config)}</pre>
                  </>
                ) : published === null && publishedVersion !== undefined ? (
                  <>
                    <p>
                      The published version {publishedVersion} did not load, so
                      there is no diff.
                    </p>
                    <pre>{pretty(view.config)}</pre>
                  </>
                ) : (
                  <>
                    <p>
                      {published === null
                        ? "Nothing is published, so every line is new."
                        : `Changes from the published version ${published.version}:`}
                    </p>
                    <pre>
                      {diff.map((d, i) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: lines repeat; their order is their identity.
                        <span key={i}>
                          {`${d.mark} `}
                          {d.mark === "-" ? (
                            <del>{d.line}</del>
                          ) : d.mark === "+" ? (
                            <ins>{d.line}</ins>
                          ) : (
                            d.line
                          )}
                          {"\n"}
                        </span>
                      ))}
                    </pre>
                  </>
                ))}
              {"config" in view && (
                <>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => openInEditor(view.version, view.config)}
                  >
                    Open in editor
                  </button>{" "}
                </>
              )}
              <button type="button" className="secondary" onClick={close}>
                Close
              </button>
            </section>
          )}
        </>
      )}
    </main>
  );
}
