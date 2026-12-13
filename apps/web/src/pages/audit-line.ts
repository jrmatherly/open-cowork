// Copied from AI-OS-MultiUser apps/web/src/pages/Audit.tsx @ ff1417a8 (adapted).
// Copied from AI-OS-MultiUser apps/web/src/pages/Teams.tsx @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.

import { when } from "../api/admin";

// new code: P0's audit row as `/api/admin/audit` answers, with the hashes and before/after left on the server and people named by email.
/** As `/api/admin/audit` answers. */
export type AuditRow = {
  seq: number;
  ts: string;
  actorSub: string | null;
  actorEmail: string | null;
  actorKind: "user" | "system" | "bot";
  action: string;
  targetType: string | null;
  targetId: string | null;
  targetEmail: string | null;
  // new code: an mcp_grant target's subject, backend and tool, or a workspace's owner, as the server words it.
  targetLabel: string | null;
  ip: string | null;
  result: "ok" | "denied" | "error";
  error: string | null;
};

/** One line of plain text. The row carries no before/after, so an amount or a key never shows. */
export function auditLine(r: AuditRow): string {
  // new code: dotted action names stand in for AI-OS's labels, so a new action needs no table entry.
  const parts = [`#${r.seq}`, when(r.ts), r.action];
  // new code: a row with no actor names its kind; a person the server can't name shows by id.
  parts.push(
    `by ${r.actorSub === null ? r.actorKind : (r.actorEmail ?? r.actorSub)}`,
  );
  // new code: a person target shows by email unless it is the actor; any other target by its type and id.
  if (r.targetType === "user" && r.targetId !== null) {
    if (r.targetId !== r.actorSub) parts.push(r.targetEmail ?? r.targetId);
  } else if (r.targetType === "user" && r.targetEmail !== null) {
    // A created user has no id yet; the server names them by the email asked for.
    parts.push(r.targetEmail);
  } else if (r.targetType !== null) {
    parts.push(`${r.targetType} ${r.targetLabel ?? r.targetId ?? ""}`.trim());
  }
  // new code: P5's budget and key rows and P4's policy rows carry no ip.
  parts.push(`ip ${r.ip ?? "—"}`);
  // new code: the failure's code adminWrite recorded, as the server passes it on.
  if (r.result !== "ok") {
    parts.push(r.error === null ? r.result : `${r.result} ${r.error}`);
  }
  return parts.join(" · ");
}
