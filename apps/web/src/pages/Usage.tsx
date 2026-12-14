import { type FormEvent, useEffect, useState } from "react";
import { errorText } from "../api/admin";
import { api } from "../api/client";
import { ScrollTable } from "./ScrollTable";

type UsageRow = {
  day: string;
  userId: string;
  email: string | null;
  model: string;
  requests: number;
  inTok: number;
  outTok: number;
  costUsd: number | null;
  unpricedRequests: number;
};
type KeyHolder = {
  userId: string;
  email: string;
  status: { weekly: { usedPercent: number }; blocked: boolean };
};
type GroupBy = "user" | "model" | "day";
type Sum = {
  requests: number;
  inTok: number;
  outTok: number;
  costUsd: number;
  /** Requests in rows whose cost is null: an older server dropped a row's whole total once one request was unpriced. */
  uncosted: number;
  unpricedRequests: number;
  /** Requests whose cost is in `costUsd`. */
  priced: number;
};
type Range = { from: string; to: string };

const TEXT: Record<string, string> = {
  upstream_unavailable: "The budget service is not answering",
};
const GROUPS: Record<GroupBy, { name: string; key: (r: UsageRow) => string }> =
  {
    user: { name: "User", key: (r) => r.userId },
    model: { name: "Model", key: (r) => r.model },
    day: { name: "Day", key: (r) => r.day },
  };

const day = (d: Date) => d.toISOString().slice(0, 10);
/** The last 7 days, today included, in UTC: the server's `usage_daily` days are UTC. */
function lastWeek(): Range {
  const now = new Date();
  return { from: day(new Date(now.getTime() - 6 * 86_400_000)), to: day(now) };
}

const empty = (): Sum => ({
  requests: 0,
  inTok: 0,
  outTok: 0,
  costUsd: 0,
  uncosted: 0,
  unpricedRequests: 0,
  priced: 0,
});
function add(s: Sum, r: UsageRow) {
  s.requests += r.requests;
  s.inTok += r.inTok;
  s.outTok += r.outTok;
  s.unpricedRequests += r.unpricedRequests;
  if (r.costUsd === null) s.uncosted += r.requests;
  else {
    s.costUsd += r.costUsd;
    s.priced += r.requests - r.unpricedRequests;
  }
}

const n = (x: number) => x.toLocaleString();
const plural = (x: number, what = "request") =>
  `${n(x)} ${what}${x === 1 ? "" : "s"}`;
const usd = (x: number) =>
  x > 0 && x < 0.005 ? "< $0.01" : `$${x.toFixed(2)}`;
/** A null cost is unpriced, never $0, and a dollar figure that misses requests says so. */
function cost(s: Sum): string {
  if (s.uncosted === 0 && s.unpricedRequests === 0) return usd(s.costUsd);
  const missing =
    s.uncosted === 0
      ? s.priced === 0
        ? `unpriced (${plural(s.unpricedRequests)})`
        : plural(s.unpricedRequests, "unpriced request")
      : `unpriced (${plural(s.unpricedRequests)}; no total for ${plural(s.uncosted)})`;
  return s.priced === 0 ? missing : `${usd(s.costUsd)} + ${missing}`;
}

/** Usage: model spend and tokens over a date range, grouped by user, model or day. */
export function Usage() {
  const [range, setRange] = useState<Range>(lastWeek);
  const [rows, setRows] = useState<UsageRow[] | null>(null);
  const [holders, setHolders] = useState<Map<string, KeyHolder>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [budgetsError, setBudgetsError] = useState<string | null>(null);
  const [groupBy, setGroupBy] = useState<GroupBy>("user");

  useEffect(() => {
    // Only this range's answer may write state; a superseded one is dropped.
    let stale = false;
    setRows(null);
    setError(null);
    setBudgetsError(null);
    void (async () => {
      const q = new URLSearchParams(range);
      const [u, b] = await Promise.allSettled([
        api<{ rows: UsageRow[] }>(`/api/admin/usage?${q}`),
        // Re-read with each range: Show also refreshes the live weekly share.
        api<{ users: KeyHolder[] }>("/api/admin/budgets"),
      ]);
      if (stale) return;
      if (u.status === "fulfilled") {
        setRows(u.value.rows);
        setError(null);
      } else {
        setError(errorText(u.reason, TEXT));
      }
      if (b.status === "fulfilled") {
        setHolders(new Map(b.value.users.map((h) => [h.userId, h])));
        setBudgetsError(null);
      } else {
        setHolders(new Map());
        setBudgetsError(`Weekly share: ${errorText(b.reason, TEXT)}`);
      }
    })();
    return () => {
      stale = true;
    };
  }, [range]);

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setRange({ from: String(f.get("from")), to: String(f.get("to")) });
  }

  const rowEmail = new Map(
    rows?.flatMap((r) => (r.email === null ? [] : [[r.userId, r.email]])),
  );
  const label = (key: string) =>
    groupBy === "user" ? (rowEmail.get(key) ?? key) : key;
  const groups = new Map<string, Sum>();
  const total = empty();
  for (const r of rows ?? []) {
    const k = GROUPS[groupBy].key(r);
    const s = groups.get(k) ?? empty();
    add(s, r);
    groups.set(k, s);
    add(total, r);
  }
  const sorted = [...groups].sort(([a], [b]) =>
    label(a).localeCompare(label(b)),
  );

  return (
    <main className="wide">
      <h1>Usage</h1>
      {error !== null && <p role="alert">{error}</p>}
      {/* The usage error already says it when models are off. */}
      {budgetsError !== null && error === null && (
        <p role="alert">{budgetsError}</p>
      )}

      <form aria-label="Date range" onSubmit={submit}>
        <label>
          From (UTC)
          <input name="from" type="date" required defaultValue={range.from} />
        </label>
        <label>
          To (UTC)
          <input name="to" type="date" required defaultValue={range.to} />
        </label>
        <button type="submit">Show</button>
      </form>

      <fieldset>
        <legend>Group by</legend>
        {(Object.keys(GROUPS) as GroupBy[]).map((g) => (
          <button
            key={g}
            type="button"
            aria-pressed={groupBy === g}
            onClick={() => setGroupBy(g)}
          >
            {GROUPS[g].name}
          </button>
        ))}
      </fieldset>

      {rows === null ? (
        error === null && <p role="status">Loading</p>
      ) : (
        <>
          <output aria-label="Totals">
            Total: {cost(total)} · {n(total.inTok)} in · {n(total.outTok)} out
          </output>
          {rows.length === 0 && <p>No usage in this range</p>}
          <ScrollTable label="Usage">
            <thead>
              <tr>
                <th>{GROUPS[groupBy].name}</th>
                <th>Requests</th>
                <th>Tokens in</th>
                <th>Tokens out</th>
                <th>Cost</th>
                {groupBy === "user" && <th>Used this week</th>}
              </tr>
            </thead>
            <tbody>
              {sorted.map(([k, s]) => {
                const status = holders.get(k)?.status;
                const over =
                  status !== undefined &&
                  (status.blocked || status.weekly.usedPercent >= 100);
                return (
                  <tr key={k}>
                    <th scope="row">{label(k)}</th>
                    <td>{n(s.requests)}</td>
                    <td>{n(s.inTok)}</td>
                    <td>{n(s.outTok)}</td>
                    <td>{cost(s)}</td>
                    {groupBy === "user" && (
                      // No budgets entry: the key was revoked or rotated since.
                      <td className={over ? "over" : undefined}>
                        {status === undefined
                          ? "—"
                          : `${status.weekly.usedPercent.toFixed(1)}%${over ? ", over budget" : ""}`}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </ScrollTable>
        </>
      )}
    </main>
  );
}
