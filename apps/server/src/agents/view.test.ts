import { accepts } from "@open-cowork/contract";
import { expect, test } from "vitest";
import type { Detail } from "../automations/member-view.js";
import {
  type AgentRow,
  agentDetailOf,
  agentRevisionDigest,
  agentRevisionId,
  type RequestRow,
  requestOf,
  routineSummaryOf,
  type TurnRow,
  toolPolicyChange,
  turnOf,
  withToolPolicyChange,
} from "./view.js";

const T = new Date("2026-12-15T09:00:00.000Z");

const row = (over: Partial<AgentRow> = {}): AgentRow => ({
  id: "6f9d1c2e-1111-4222-8333-444455556666",
  org_id: "org1",
  user_id: "u1",
  name: "Inbox helper",
  brief: "Sort my inbox.",
  tool_policy: { connections: {}, tools: {} },
  monthly_budget_micros: null,
  archived_at: null,
  created_at: T,
  updated_at: T,
  ...over,
});

const owner = { memberId: "u1", name: "Pat" };

const routineDetail = (withRun: boolean): Detail =>
  ({
    automation: {
      id: "a1",
      name: "Morning brief",
      state: "active",
      nextDueAt: T.getTime() + 3_600_000,
    },
    revision: {
      schedule: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
    },
    latestRun: withRun
      ? {
          id: "job-1",
          status: "failed",
          createdAt: T.getTime(),
          finishedAt: T.getTime() + 1000,
        }
      : null,
  }) as unknown as Detail;

const OWNER = { role: "owner" as const, sharedWith: [] };
const NO_SPEND = { monthMicros: 0, unpricedTokens: 0 };

test("detail_spend_reports_owner_budget_and_over", () => {
  const spend = { monthMicros: 5_000_000, unpricedTokens: 12 };
  const over = agentDetailOf(
    row({ monthly_budget_micros: 5_000_000 }),
    owner,
    [],
    0,
    spend,
    OWNER,
  );
  expect(accepts.personalAgentDetail(over)).toBe(true);
  expect(over.spend).toEqual({
    monthMicros: 5_000_000,
    unpricedTokens: 12,
    budgetMicros: 5_000_000,
    ownerBudgetMicros: 5_000_000,
    adminBudgetMicros: null,
    overBudget: true,
  });
  const under = agentDetailOf(
    row({ monthly_budget_micros: 5_000_001 }),
    owner,
    [],
    0,
    spend,
    OWNER,
  );
  expect(under.spend.overBudget).toBe(false);
  const none = agentDetailOf(row(), owner, [], 0, spend, OWNER);
  expect(none.spend.budgetMicros).toBeNull();
  expect(none.spend.overBudget).toBe(false);
});

test("a_detail_carries_every_field_the_client_reads", () => {
  const d = agentDetailOf(
    row({ monthly_budget_micros: 5_000_000 }),
    owner,
    [],
    0,
    NO_SPEND,
    OWNER,
  );
  expect(accepts.personalAgentDetail(d)).toBe(true);
  expect(d.role).toBe("owner");
  expect(d.canShare).toBe(true);
  expect(d.listed).toBe(true);
  expect(d.sharedWith).toEqual([]);
  expect(d.audience.teams).toEqual([]);
  expect(d.spend.monthMicros).toBe(0);
  expect(d.spend.ownerBudgetMicros).toBe(5_000_000);
  expect(d.agent.state).toBe("active");
  expect(d.agent.memberId).toBeNull();
  expect(d.agent.pausedAt).toBeNull();
  expect(d.revision.defaultExecutionTarget).toBe("cloud");
  expect(d.revision.version).toBe(1);
  expect(d.agent.currentRevisionId).toBe(d.revision.id);
  expect(
    agentDetailOf(row(), owner, [], 0, NO_SPEND, OWNER).revision.toolPolicy,
  ).toEqual({
    connections: {},
    tools: {},
  });
  expect("request" in d).toBe(false);
  for (const t of [d.agent.createdAt, d.agent.updatedAt, d.revision.createdAt])
    expect(t).toMatch(/Z$/);
});

test("an_archived_agent_reads_archived", () => {
  const d = agentDetailOf(
    row({ archived_at: T }),
    owner,
    [],
    0,
    NO_SPEND,
    OWNER,
  );
  expect(accepts.personalAgentDetail(d)).toBe(true);
  expect(d.agent.state).toBe("archived");
  expect(d.canShare).toBe(false);
  expect(d.agent.archivedAt).toBe(T.toISOString());
});

test("the_revision_id_changes_only_with_content", () => {
  const base = row();
  const id = agentRevisionId(base);
  expect(agentRevisionDigest(base)).toMatch(/^[0-9a-f]{64}$/);
  expect(id).toBe(`rev_${agentRevisionDigest(base).slice(0, 24)}`);
  expect(agentRevisionId(row({ name: "Other" }))).toBe(id);
  expect(agentRevisionId(row({ brief: "Other" }))).not.toBe(id);
  expect(
    agentRevisionId(
      row({ tool_policy: { connections: { c1: "allow" }, tools: {} } }),
    ),
  ).not.toBe(id);
  expect(agentRevisionId(row({ monthly_budget_micros: 1 }))).not.toBe(id);
});

test("a_routine_summary_has_iso_times", () => {
  const s = routineSummaryOf(routineDetail(true));
  expect(s.nextDueAt).toMatch(/^\d{4}-.*Z$/);
  expect(s.latestRun?.createdAt).toMatch(/^\d{4}-.*Z$/);
  expect(s.latestRun?.status).toBe("failed");
  expect(routineSummaryOf(routineDetail(false)).latestRun).toBeNull();
  const d = agentDetailOf(row(), owner, [s], 0, NO_SPEND, OWNER);
  expect(accepts.personalAgentDetail(d)).toBe(true);
  expect(d.routineCount).toBe(1);
});

const turnRow = (over: Partial<TurnRow> = {}): TurnRow => ({
  id: "7a1d1c2e-1111-4222-8333-444455556666",
  agent_id: "6f9d1c2e-1111-4222-8333-444455556666",
  share_id: null,
  routine_id: null,
  client_message_id: "c-1",
  message: "hello",
  status: "running",
  reply: null,
  parts: null,
  error: null,
  token_id: "8b1d1c2e-1111-4222-8333-444455556666",
  created_at: T,
  finished_at: null,
  ...over,
});

test("a_running_turn_maps", () => {
  const turn = turnOf(turnRow());
  expect(turn).toMatchObject({ reply: null, finishedAt: null });
  expect("parts" in turn).toBe(false);
  expect("token_id" in turn).toBe(false);
  expect("tokenId" in turn).toBe(false);
  expect(turnOf(turnRow({ parts: [] }))).not.toHaveProperty("parts");
  expect(accepts.personalAgentTurn({ turn })).toBe(true);
});

test("a_finished_turn_has_iso_times_and_parts", () => {
  const turn = turnOf(
    turnRow({
      status: "succeeded",
      reply: "Done.",
      parts: [{ type: "text", text: "Done." }],
      finished_at: new Date(T.getTime() + 5000),
    }),
  );
  expect(turn).toMatchObject({
    status: "succeeded",
    reply: "Done.",
    parts: [{ type: "text", text: "Done." }],
    createdAt: "2026-12-15T09:00:00.000Z",
    finishedAt: "2026-12-15T09:00:05.000Z",
  });
  expect(accepts.personalAgentTurn({ turn })).toBe(true);
});

test("turn_times_end_in_z_and_parse", () => {
  const d = new Date(1765843200000);
  const turn = turnOf(
    turnRow({
      status: "failed",
      error: "stopped",
      created_at: d,
      finished_at: d,
    }),
  );
  expect(turn.createdAt).toBe(d.toISOString());
  expect(turn.createdAt).toMatch(/\.\d{3}Z$/);
  expect(turn.finishedAt).toMatch(/\.\d{3}Z$/);
  expect(accepts.personalAgentTurn({ turn })).toBe(true);
  expect(accepts.personalAgentStandingChat({ turns: [turn] })).toBe(true);
  // What pg would give for a timestamp passed through without toISOString.
  const offset = { ...turn, createdAt: "2026-12-15T09:00:00.000+00:00" };
  expect(accepts.personalAgentTurn({ turn: offset })).toBe(false);
  expect(accepts.personalAgentStandingChat({ turns: [offset] })).toBe(false);
});

const people = new Map(
  [owner, { memberId: "u2", name: "Bo" }].map((p) => [p.memberId, p]),
);

const request = (over: Partial<RequestRow> = {}): RequestRow => ({
  id: "7a1d1c2e-1111-4222-8333-444455556666",
  agent_id: row().id,
  turn_id: "8b1d1c2e-1111-4222-8333-444455556666",
  call_id: "call_1",
  requested_by: null,
  awaiting_requester: false,
  summary: 'Add the routine "Morning digest".',
  change: {
    newRoutine: {
      name: "Morning digest",
      instructions: "Summarise my inbox.",
      schedule: {
        kind: "daily",
        timezone: "America/Chicago",
        hour: 9,
        minute: 0,
      },
    },
  },
  status: "pending",
  decided_by: null,
  decided_at: null,
  created_at: T,
  ...over,
});

test("a_pending_request_can_be_approved_or_denied", () => {
  const r = requestOf(request(), row(), people, "u1");
  expect(accepts.personalAgentRequest(r)).toBe(true);
  expect(r).toMatchObject({
    kind: "change",
    status: "pending",
    agentId: row().id,
    requestedBy: { memberId: "u1", name: "Inbox helper" },
    requestedByCaller: false,
    runId: null,
    connectionId: null,
    connectionName: null,
    toolName: null,
    toolTitle: null,
    decidedBy: null,
    decidedAt: null,
    createdAt: T.toISOString(),
  });
  expect(r.canDecide).toEqual(["approve", "deny"]);
});

test("a_decided_request_cannot_be_decided", () => {
  const at = new Date(T.getTime() + 60_000);
  const r = requestOf(
    request({ status: "denied", decided_by: "u1", decided_at: at }),
    row(),
    people,
    "u1",
  );
  expect(accepts.personalAgentRequest(r)).toBe(true);
  expect(r.canDecide).toEqual([]);
  expect(r.decidedBy).toEqual(owner);
  expect(r.decidedAt).toBe(at.toISOString());
});

test("a_request_names_the_agent_until_its_person_says_yes", () => {
  const from = (awaiting_requester: boolean, viewer: string) =>
    requestOf(
      request({ requested_by: "u2", awaiting_requester }),
      row(),
      people,
      viewer,
    );
  const yes = ["approve", "deny"];
  expect(from(true, "u2")).toMatchObject({
    requestedBy: { memberId: "u2", name: "Inbox helper" },
    requestedByCaller: true,
    canDecide: yes,
  });
  expect(from(true, "u1").canDecide).toEqual([]);
  expect(from(false, "u1")).toMatchObject({
    requestedBy: { memberId: "u2", name: "Bo" },
    requestedByCaller: false,
    canDecide: yes,
  });
  expect(from(false, "u2").canDecide).toEqual([]);
});

test("a_tool_policy_change_holds_only_what_changed_and_merges_back", () => {
  const current = {
    connections: { a: "ask", b: "block" },
    tools: { a: { read: "allow", send: "block" }, b: { x: "block" } },
  };
  const next = {
    connections: { a: "ask", c: "block" },
    // Names that Object.prototype also has.
    tools: {
      a: { read: "allow", toString: "block" },
      constructor: { y: "ask" },
    },
  } as unknown as typeof current;
  const change = toolPolicyChange(current, next);
  expect(change).toEqual({
    connections: { b: null, c: "block" },
    tools: {
      a: { send: null, toString: "block" },
      b: { x: null },
      constructor: { y: "ask" },
    },
  });
  expect(withToolPolicyChange(current, change)).toEqual(next);
  expect(toolPolicyChange(next, next)).toEqual({ connections: {}, tools: {} });
});
