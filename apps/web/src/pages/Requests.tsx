import { useCallback, useEffect, useRef, useState } from "react";
import { errorText, when } from "../api/admin";
import { api, post } from "../api/client";
import { ScrollTable } from "./ScrollTable";
import { SkillRequests } from "./SkillRequests";

// The server's `AdminRequest` (`requests/usage-reset.ts`).
type AdminRequest = {
  id: string;
  userId: string;
  email: string | null;
  reason: string;
  status: "pending" | "approved" | "denied" | "expired";
  createdAt: string;
  expiresAt: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  timeframe: "day" | "week";
  usedMicroUsd: number;
  baseAllowanceMicroUsd: number;
  allowanceMicroUsd: number;
};

const APPROVE = "Approve: full fresh allowance, daily and weekly";

const ACTIONS = {
  approve: {
    ask: (who: string) =>
      `Approve the request from ${who}? This resets their daily and weekly spend to zero now, so they get a full fresh allowance for both. Their plan and limits do not change. The desktop told them they asked for a smaller amount.`,
    done: "Approved. Their spend is reset.",
  },
  decline: {
    ask: (who: string) =>
      `Decline the request from ${who}? They cannot ask again until this limit resets.`,
    done: "Declined.",
  },
};

const TEXT: Record<string, string> = {
  request_not_pending: "This request is no longer waiting. Reload the page.",
  no_model_key:
    "This member has no model key, so there is nothing to reset. Decline the request.",
  // The server sends this from the key read, or when the plugin refused our credentials: neither changes anything.
  upstream_unavailable:
    "The budget service is not answering. Nothing was changed.",
  reset_unconfirmed:
    "The budget service did not confirm the reset, and the request is still waiting. The reset may have applied: check the member's row on the Keys page before you try again.",
  reset_not_available:
    "This member has no usage limit to reset now. Decline the request.",
  models_not_configured: "Models are not set up on this server.",
};

const STATUS = { approved: "Approved", denied: "Declined", expired: "Expired" };

const usd = (micro: number) => `$${(micro / 1_000_000).toFixed(2)}`;
const member = (r: AdminRequest) => r.email ?? r.userId;
const limit = (r: AdminRequest) =>
  `${r.timeframe === "day" ? "Daily" : "Weekly"} limit, ${usd(r.usedMicroUsd)} of ${usd(r.allowanceMicroUsd)}`;

/** Requests: what members ask an admin for. Usage resets here, skills in `SkillRequests`. */
export function Requests() {
  const [requests, setRequests] = useState<AdminRequest[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Only the newest load may write state; an older answer arriving late is dropped.
  const latest = useRef(0);
  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const b = await api<{ requests: AdminRequest[] }>("/api/admin/requests");
      if (mine !== latest.current) return;
      setRequests(b.requests);
      setError(null);
    } catch (e) {
      if (mine === latest.current) setError(errorText(e, TEXT));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function review(r: AdminRequest, action: keyof typeof ACTIONS) {
    if (!window.confirm(ACTIONS[action].ask(member(r)))) return;
    setBusy(true);
    setNotice(null);
    try {
      await post(
        `/api/admin/requests/${encodeURIComponent(r.id)}/${action}`,
        {},
      );
      setNotice(ACTIONS[action].done);
      setError(null);
      await load();
    } catch (e) {
      // The call may have reached the server: show its current list, then the error.
      const text = errorText(e, TEXT);
      await load();
      setError(text);
    } finally {
      setBusy(false);
    }
  }

  const waiting = requests?.filter((r) => r.status === "pending") ?? [];
  const reviewed = requests?.filter((r) => r.status !== "pending") ?? [];

  return (
    <main className="wide">
      <h1>Requests</h1>
      <h2>Usage</h2>
      <p>
        Members ask here for more usage when a limit runs out. Approving resets
        the member's spend; it does not change their plan.
      </p>
      {error !== null && <p role="alert">{error}</p>}
      {notice !== null && <p role="status">{notice}</p>}

      {requests === null ? (
        error === null && <p role="status">Loading</p>
      ) : (
        <>
          <h3>Waiting</h3>
          {waiting.length === 0 ? (
            <p>No requests are waiting.</p>
          ) : (
            <ScrollTable label="Waiting requests">
              <thead>
                <tr>
                  <th>Member</th>
                  <th>Limit</th>
                  <th>Reason</th>
                  <th>Asked</th>
                  <th>Limit resets</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {waiting.map((r) => (
                  <tr key={r.id}>
                    <td>{member(r)}</td>
                    <td>{limit(r)}</td>
                    <td>{r.reason}</td>
                    <td>{when(r.createdAt)}</td>
                    <td>{when(r.expiresAt)}</td>
                    <td>
                      <button
                        type="button"
                        disabled={busy}
                        aria-label={`${APPROVE}, for ${member(r)}`}
                        onClick={() => void review(r, "approve")}
                      >
                        {APPROVE}
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        aria-label={`Decline, for ${member(r)}`}
                        onClick={() => void review(r, "decline")}
                      >
                        Decline
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </ScrollTable>
          )}

          {reviewed.length > 0 && (
            <>
              <h3>Reviewed</h3>
              <ScrollTable label="Reviewed requests">
                <thead>
                  <tr>
                    <th>Member</th>
                    <th>Limit</th>
                    <th>Status</th>
                    <th>By</th>
                    <th>When</th>
                  </tr>
                </thead>
                <tbody>
                  {reviewed.map((r) => (
                    <tr key={r.id}>
                      <td>{member(r)}</td>
                      <td>{limit(r)}</td>
                      <td>{STATUS[r.status as keyof typeof STATUS]}</td>
                      <td>{r.reviewedBy ?? "—"}</td>
                      <td>{when(r.reviewedAt ?? r.expiresAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </ScrollTable>
            </>
          )}
        </>
      )}
      <SkillRequests />
    </main>
  );
}
