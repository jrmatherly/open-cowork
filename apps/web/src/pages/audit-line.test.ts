// Copied from AI-OS-MultiUser apps/web/src/pages/audit-line.test.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { describe, expect, it } from "vitest";
import { when } from "../api/admin";
import { type AuditRow, auditLine } from "./audit-line";

// new code: P0's row shape replaces AI-OS's type/actorId/subjectId/data; the server names people by email.
const row = (r: Partial<AuditRow>): AuditRow => ({
  seq: 7,
  ts: "2026-11-29T10:00:00.000Z",
  actorSub: "u-admin",
  actorEmail: "a@example.com",
  actorKind: "user",
  action: "identity.login",
  targetType: null,
  targetId: null,
  targetEmail: null,
  targetLabel: null,
  ip: "203.0.113.9",
  result: "ok",
  error: null,
  ...r,
});

describe("an audit line", () => {
  it("names people by email and shows the target", () => {
    const line = auditLine(
      row({
        action: "admin.user.groups_changed",
        targetType: "user",
        targetId: "u-bob",
        targetEmail: "b@example.com",
      }),
    );
    expect(line).toMatch(
      /^#7 · .+ · admin\.user\.groups_changed · by a@example\.com · b@example\.com · ip 203\.0\.113\.9$/,
    );
  });

  it("names a target that is no person by its type and id", () => {
    const line = auditLine(
      row({
        action: "mcp.grant.added",
        targetType: "mcp_grant",
        targetId: "12",
      }),
    );
    expect(line).toMatch(
      /mcp\.grant\.added · by a@example\.com · mcp_grant 12 ·/,
    );
  });

  it("names an MCP grant target by the label the server sends", () => {
    const line = auditLine(
      row({
        action: "mcp.grant.removed",
        targetType: "mcp_grant",
        targetId: "12",
        targetLabel: "b@example.com on github / create_issue",
      }),
    );
    expect(line).toMatch(
      /mcp\.grant\.removed · by a@example\.com · mcp_grant b@example\.com on github \/ create_issue ·/,
    );
  });

  // new code: the server sends no before/after, so the line can only show the fields named here.
  it("shows no amount or key, only who, what and where", () => {
    const line = auditLine(
      row({
        action: "budget.user.set",
        actorSub: "u-admin",
        targetType: "user",
        targetId: "u-bob",
        targetEmail: "b@example.com",
        ip: null,
      }),
    );
    expect(line).toMatch(
      /^#7 · .+ · budget\.user\.set · by a@example\.com · b@example\.com$/,
    );
    expect(line).not.toMatch(/\$|usd|weekly/i);
  });

  it("names a created user by email before they have an id", () => {
    const line = auditLine(
      row({
        action: "admin.user.created",
        targetType: "user",
        targetId: null,
        targetEmail: "new@example.com",
      }),
    );
    expect(line).toMatch(
      /admin\.user\.created · by a@example\.com · new@example\.com · ip /,
    );
  });

  it("says a system row has no person behind it", () => {
    const line = auditLine(
      row({
        action: "identity.sync",
        actorSub: null,
        actorEmail: null,
        actorKind: "system",
        targetType: "user",
        targetId: "u-bob",
        targetEmail: "b@example.com",
        ip: null,
      }),
    );
    expect(line).toMatch(
      /^#7 · .+ · identity\.sync · by system · b@example\.com$/,
    );
  });

  it("does not repeat an actor who is their own target", () => {
    const line = auditLine(
      row({
        action: "model_key.revealed",
        actorSub: "u-bob",
        actorEmail: "b@example.com",
        targetType: "user",
        targetId: "u-bob",
        targetEmail: "b@example.com",
      }),
    );
    expect(line).toMatch(/model_key\.revealed · by b@example\.com · ip /);
  });

  it("shows the time in the viewer's zone", () => {
    expect(auditLine(row({}))).toContain(
      ` · ${when("2026-11-29T10:00:00.000Z")} · `,
    );
  });

  it("shows an unknown person's id rather than nothing", () => {
    const line = auditLine(row({ actorSub: "u-gone", actorEmail: null }));
    expect(line).toContain("by u-gone");
  });

  it("leaves the address out when there is none", () => {
    expect(auditLine(row({ ip: null }))).not.toMatch(/ · ip /);
  });

  it("shows the address when there is one", () => {
    expect(auditLine(row({ ip: "192.0.2.7" }))).toContain("ip 192.0.2.7");
  });

  it("shows a refused or failed result, and the failure's code", () => {
    expect(
      auditLine(row({ action: "admin.denied", result: "denied" })),
    ).toMatch(/ · denied$/);
    expect(
      auditLine(row({ result: "error", error: "upstream_unavailable" })),
    ).toMatch(/ · error upstream_unavailable$/);
  });
});
