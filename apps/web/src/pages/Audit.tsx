// Copied from AI-OS-MultiUser apps/web/src/pages/Audit.tsx @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.

import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { errorText } from "../api/admin";
import { api } from "../api/client";
import { type AuditRow, auditLine } from "./audit-line";

type Page = { rows: AuditRow[]; next: number | null };
type Verdict = { ok: boolean; brokenAt: number | null };
type User = { id: string; email: string };
// new code: the action/actor filter, which AI-OS's page lacks.
type Filter = { action: string; actor: string };

/** The audit log, newest first, filtered by action or actor, and whether its hash chain holds. */
export function Audit() {
  const [users, setUsers] = useState<User[]>([]);
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [rows, setRows] = useState<AuditRow[] | null>(null);
  const [next, setNext] = useState<number | null>(null);
  const [filter, setFilter] = useState<Filter>({ action: "", actor: "" });
  const [busy, setBusy] = useState(false);
  // new code: first-load errors (verify, users) outlive a new filter; a list error is replaced by the next load.
  const [startErrors, setStartErrors] = useState<string[]>([]);
  const [listError, setListError] = useState<string | null>(null);
  const errors = listError === null ? startErrors : [...startErrors, listError];

  useEffect(() => {
    void Promise.allSettled([
      api<Verdict>("/api/admin/audit/verify"),
      // shortcut: the actor filter offers the directory's first page (50) only; page it when orgs outgrow that.
      api<{ users: User[] }>("/api/admin/users"),
    ]).then(([v, u]) => {
      if (v.status === "fulfilled") setVerdict(v.value);
      if (u.status === "fulfilled") setUsers(u.value.users);
      const failed = [v, u].flatMap((r) =>
        r.status === "rejected" ? [errorText(r.reason, {})] : [],
      );
      setStartErrors(failed);
    });
  }, []);

  // new code: only the newest load may write state; an older answer arriving late is dropped.
  const latest = useRef(0);
  const load = useCallback(async (f: Filter, before?: number) => {
    const mine = ++latest.current;
    const q = new URLSearchParams({ limit: "50" });
    if (f.action !== "") q.set("action", f.action);
    if (f.actor !== "") q.set("actor", f.actor);
    if (before !== undefined) q.set("before", String(before));
    setBusy(true);
    setListError(null);
    try {
      const page = await api<Page>(`/api/admin/audit?${q}`);
      if (mine !== latest.current) return;
      setRows((seen) =>
        before === undefined ? page.rows : [...(seen ?? []), ...page.rows],
      );
      setNext(page.next);
    } catch (e) {
      if (mine !== latest.current) return;
      setListError(errorText(e, {}));
      // A fresh load that fails must not leave the old filter's rows under the new one.
      if (before === undefined) setRows(null);
    } finally {
      if (mine === latest.current) setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load(filter);
  }, [filter, load]);

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setFilter({
      action: String(f.get("action")).trim(),
      actor: String(f.get("actor")),
    });
  }

  return (
    <main className="wide">
      <h1>Audit log</h1>
      {verdict?.ok === true && <p role="status">Chain verified.</p>}
      {verdict?.ok === false && (
        <p role="alert">
          The audit chain is broken at entry #{verdict.brokenAt}. Rows from
          there on may have been changed.
        </p>
      )}
      {errors.map((e, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: two errors may share text, and the list never reorders.
        <p role="alert" key={i}>
          {e}
        </p>
      ))}

      <form aria-label="Filter" onSubmit={submit}>
        <label>
          Action (exact)
          <input
            name="action"
            placeholder="admin.user.created"
            list="audit-actions"
          />
        </label>
        {/* new code: suggest the actions already on the page. */}
        <datalist id="audit-actions">
          {[...new Set(rows?.map((r) => r.action))].sort().map((a) => (
            <option key={a} value={a} />
          ))}
        </datalist>
        <label>
          Actor
          <select name="actor" defaultValue="">
            <option value="">Anyone</option>
            {users.map((u) => (
              <option key={u.id} value={u.id}>
                {u.email}
              </option>
            ))}
          </select>
        </label>
        <button type="submit">Show</button>
      </form>

      {rows === null ? (
        listError === null && <p role="status">Loading</p>
      ) : (
        <>
          {rows.length === 0 && <p>No entries match.</p>}
          <ul className="activity" aria-label="Audit entries">
            {rows.map((r) => (
              <li key={r.seq}>{auditLine(r)}</li>
            ))}
          </ul>
          {next !== null && (
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => void load(filter, next)}
            >
              Show more
            </button>
          )}
        </>
      )}
    </main>
  );
}
