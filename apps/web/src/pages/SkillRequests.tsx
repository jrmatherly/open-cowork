import { useCallback, useEffect, useRef, useState } from "react";
import { errorText, useEditorFocus, when } from "../api/admin";
import { api, post } from "../api/client";
import { ScrollTable } from "./ScrollTable";

// The server's admin skill request types (`skills/admin-routes.ts`).
type SkillRequest = {
  id: string;
  userId: string;
  email: string | null;
  name: string;
  title: string;
  reason: string | null;
  status: "pending" | "approved" | "denied";
  /** What the organization has under this name: this text, other text, nothing, or not known yet. */
  inOrg: "unknown" | "absent" | "same" | "different";
  sha256: string;
  size: number;
  createdAt: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
};
type SkillRequestDetail = SkillRequest & {
  text: string;
  current: { text: string; sha256: string } | null;
  path: string | null;
};

type SkillRequestList = {
  enabled: boolean;
  requests: SkillRequest[];
};

const LIST = "/api/admin/skill-requests";

const ACTIONS = {
  approve: {
    ask: (what: string) =>
      `Approve ${what}? This lets the text into every member's agent.`,
    done: "Approved.",
  },
  decline: {
    ask: (what: string) => `Decline ${what}? It is not shared with everyone.`,
    done: "Declined.",
  },
};

const TEXT: Record<string, string> = {
  request_not_pending:
    "This request is no longer waiting. Someone may have reviewed it already.",
  not_found:
    "This request is no longer here. The member may have withdrawn it.",
};

const member = (r: SkillRequest) => r.email ?? r.userId;
const what = (r: SkillRequest) => `${r.name} from ${member(r)}`;
/** The server retries a failed load and looks the same while it does. */
const LASTS =
  'If this lasts, check WORKSPACE_SKILLS_COMMIT and the server log for "org skills not loaded".';
const APPROVED = {
  unknown: "Approved; not known yet whether it is published",
  absent: "Approved, waiting to be published",
  same: "Published",
  different: "Approved; the organization's skill has different text",
};
/** What to do with an approved file; the path follows. */
const COMMIT = {
  unknown: `Do not commit this file yet: the organization's skills are not loaded, so it could replace a newer text. Open it again in a few minutes. ${LASTS} Its place in the skills repository is `,
  absent:
    "First check that the skills repository has no newer file there. Then commit this one, unchanged, as ",
  same: "This text is published. Its file in the skills repository is ",
  different:
    "The organization's skill has different text. Commit this file only if it should replace the text below and anything newer in the repository. Its place in the skills repository is ",
};
const statusOf = (r: SkillRequest) =>
  r.status === "denied" ? "Declined" : APPROVED[r.inOrg];

// Control, format, private-use and unassigned characters, and those a browser draws as nothing.
const HIDDEN = /(?![\n\r\t])[\p{C}\p{Default_Ignorable_Code_Point}]/gu;
const HIDDEN_NAMED = 10;

/** An admin approves what every agent will read, so what the page can't show is named. */
function HiddenCharacters({ text }: { text: string }) {
  const found = new Map<string, { count: number; line: number }>();
  let total = 0;
  for (const [i, line] of text.split("\n").entries())
    for (const [char] of line.matchAll(HIDDEN)) {
      total++;
      const seen = found.get(char);
      if (seen) seen.count++;
      else found.set(char, { count: 1, line: i + 1 });
    }
  if (total === 0) return null;
  const names = [...found].slice(0, HIDDEN_NAMED).map(([char, f]) => {
    const code = char.codePointAt(0)?.toString(16).toUpperCase();
    return `U+${code?.padStart(4, "0")} (${f.count}, first on line ${f.line})`;
  });
  const more = found.size - names.length;
  return (
    <p className="warning">
      {total === 1
        ? "1 character in this text does not show below: "
        : `${total} characters in this text do not show below: `}
      {names.join(", ")}
      {more > 0 && `, and ${more} more kinds`}. They can hide instructions from
      you, but not from an agent. U+FE0F and U+200D are normal in emoji.
    </p>
  );
}

/** Skill text as it is: never rendered, because it is what every agent would read. */
function RawText({ label, text }: { label: string; text: string }) {
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll box must be focusable to be scrolled by keyboard
    <section className="text-scroll" aria-label={label} tabIndex={0}>
      <pre>{text}</pre>
    </section>
  );
}

function Download({ text }: { text: string }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    // A Blob encodes a string as UTF-8 and changes nothing else.
    const made = URL.createObjectURL(
      new Blob([text], { type: "application/octet-stream" }),
    );
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [text]);
  return (
    <a href={url} download="SKILL.md">
      Download SKILL.md
    </a>
  );
}

/** Skills: members' requests to share a skill with everyone, reviewed here. */
export function SkillRequests() {
  const [list, setList] = useState<SkillRequestList | null>(null);
  const [detail, setDetail] = useState<SkillRequestDetail | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const section = useRef<HTMLHeadingElement>(null);

  // The status is in the key, so an approval moves focus from its button to the new heading.
  const { heading, opener } = useEditorFocus(
    detail && `${detail.id} ${detail.status}`,
  );

  // Only the newest load may write state; an older answer arriving late is dropped.
  const latestList = useRef(0);
  const load = useCallback(async () => {
    const mine = ++latestList.current;
    try {
      const b = await api<SkillRequestList>(LIST);
      if (mine !== latestList.current) return;
      setList(b);
      setListError(null);
    } catch (e) {
      if (mine === latestList.current) setListError(errorText(e, TEXT));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // The same rule for the detail. A failed load closes the review.
  const latestDetail = useRef(0);
  async function show(id: string): Promise<string | null> {
    const mine = ++latestDetail.current;
    try {
      const d = await api<SkillRequestDetail>(
        `${LIST}/${encodeURIComponent(id)}`,
      );
      if (mine === latestDetail.current) setDetail(d);
      return null;
    } catch (e) {
      if (mine !== latestDetail.current) return null;
      setDetail(null);
      return errorText(e, TEXT);
    }
  }

  async function open(r: SkillRequest, from: HTMLElement) {
    opener.current = from;
    setNotice(null);
    setError(null);
    const failed = await show(r.id);
    if (failed === null) return;
    setError(failed);
    // The reload may remove the row that has focus.
    opener.current = null;
    section.current?.focus();
    await load();
  }

  function close() {
    latestDetail.current++;
    setDetail(null);
  }

  async function review(d: SkillRequestDetail, action: keyof typeof ACTIONS) {
    if (!window.confirm(ACTIONS[action].ask(what(d)))) return;
    // Drops a detail still loading, so it can't replace the outcome.
    latestDetail.current++;
    // The row that opened the review moves or goes.
    opener.current = section.current;
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      await post(`${LIST}/${encodeURIComponent(d.id)}/${action}`, {});
      setNotice(ACTIONS[action].done);
      if (action === "decline") {
        setDetail(null);
        await load();
        return;
      }
      // Read again: the organization's skill may have changed since the review opened.
      const [failed] = await Promise.all([show(d.id), load()]);
      setError(failed);
    } catch (e) {
      // The call may have reached the server: show what it holds now.
      setError(errorText(e, TEXT));
      await Promise.all([load(), show(d.id)]);
    } finally {
      setBusy(false);
    }
  }

  if (list === null ? listError === null : !list.enabled) return null;

  const waiting = list?.requests.filter((r) => r.status === "pending") ?? [];
  const reviewed = list?.requests.filter((r) => r.status !== "pending") ?? [];
  // Both go to the same path, so committing the older one would undo the newer.
  const replaced = (r: SkillRequest) =>
    r.status === "approved" &&
    r.inOrg !== "same" &&
    reviewed.some(
      (o) =>
        o.status === "approved" &&
        o.name === r.name &&
        (o.reviewedAt ?? "") > (r.reviewedAt ?? ""),
    );

  return (
    <section aria-labelledby="skill-requests-heading">
      <h2 id="skill-requests-heading" ref={section} tabIndex={-1}>
        Skills
      </h2>
      <p>Members ask here to share one of their skills with everyone.</p>
      {listError !== null && <p role="alert">{listError}</p>}
      {error !== null && <p role="alert">{error}</p>}
      {notice !== null && <p role="status">{notice}</p>}

      {list !== null && (
        <>
          <h3>Waiting</h3>
          {waiting.length === 0 ? (
            <p>No skills are waiting.</p>
          ) : (
            <ScrollTable label="Waiting skill requests">
              <thead>
                <tr>
                  <th>Member</th>
                  <th>Skill</th>
                  <th>Reason</th>
                  <th>Asked</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {waiting.map((r) => (
                  <tr key={r.id}>
                    <td>{member(r)}</td>
                    <td>
                      {r.name}: <bdi>{r.title}</bdi>
                    </td>
                    <td>
                      <bdi>{r.reason ?? "—"}</bdi>
                    </td>
                    <td>{when(r.createdAt)}</td>
                    <td>
                      <button
                        type="button"
                        disabled={busy}
                        aria-label={`Review ${what(r)}`}
                        onClick={(e) => void open(r, e.currentTarget)}
                      >
                        Review
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </ScrollTable>
          )}
        </>
      )}

      {reviewed.length > 0 && (
        <>
          <h3>Reviewed</h3>
          <ScrollTable label="Reviewed skill requests">
            <thead>
              <tr>
                <th>Member</th>
                <th>Skill</th>
                <th>Status</th>
                <th>By</th>
                <th>When</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {reviewed.map((r) => (
                <tr key={r.id}>
                  <td>{member(r)}</td>
                  <td>
                    {r.name}: <bdi>{r.title}</bdi>
                  </td>
                  <td>
                    {replaced(r)
                      ? "Approved, replaced by a later approval"
                      : statusOf(r)}
                  </td>
                  <td>{r.reviewedBy ?? "—"}</td>
                  <td>{when(r.reviewedAt)}</td>
                  <td>
                    {r.status === "approved" && !replaced(r) && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={busy}
                        aria-label={`Get the file for ${what(r)}, approved ${when(r.reviewedAt)}`}
                        onClick={(e) => void open(r, e.currentTarget)}
                      >
                        Get the file
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </ScrollTable>
        </>
      )}

      {detail !== null && (
        <section aria-labelledby="skill-review-heading">
          <h3 id="skill-review-heading" ref={heading} tabIndex={-1}>
            {detail.status === "pending" ? "Review" : "Approved:"} {detail.name}
          </h3>
          <p>
            <bdi>{detail.title}</bdi>, from {member(detail)}
          </p>
          {detail.status === "pending" ? (
            <p className="warning">
              Approving lets this text into every member's agent. Read all of it
              first. It goes out when you commit the file.
              {detail.inOrg === "unknown" &&
                ` The organization's skills are not loaded yet, so this page can't show whether it replaces one. ${LASTS}`}
            </p>
          ) : (
            <>
              {detail.path === null ? (
                <p>No skills repository is configured.</p>
              ) : (
                <p>
                  {COMMIT[detail.inOrg]}
                  <code>{detail.path}</code>.
                </p>
              )}
              <p>
                <Download text={detail.text} />
              </p>
            </>
          )}
          <h4>Requested text</h4>
          <p>
            {detail.size.toLocaleString()} bytes, SHA-256{" "}
            <code>{detail.sha256}</code>
          </p>
          <HiddenCharacters text={detail.text} />
          <RawText
            label={`Requested text of ${detail.name}`}
            text={detail.text}
          />
          {/* Once published, the organization's text is this text. */}
          {detail.current !== null &&
            !(detail.status === "approved" && detail.inOrg === "same") && (
              <>
                <h4>The organization's text today</h4>
                <p>
                  This replaces the organization's skill named {detail.name}.
                </p>
                <RawText
                  label={`The organization's text of ${detail.name} today`}
                  text={detail.current.text}
                />
              </>
            )}
          <p>
            {detail.status === "pending" && (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void review(detail, "approve")}
                >
                  Approve
                </button>{" "}
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() => void review(detail, "decline")}
                >
                  Decline
                </button>{" "}
              </>
            )}
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={close}
            >
              Close
            </button>
          </p>
        </section>
      )}
    </section>
  );
}
