import { accepts } from "@open-cowork/contract";
import { expect, test } from "vitest";
import type { Detail } from "../automations/member-view.js";
import {
  type AgentRow,
  agentDetailOf,
  agentRevisionDigest,
  agentRevisionId,
  routineSummaryOf,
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

test("a_detail_carries_every_field_the_client_reads", () => {
  const d = agentDetailOf(
    row({ monthly_budget_micros: 5_000_000 }),
    owner,
    [],
    0,
  );
  expect(accepts.personalAgentDetail(d)).toBe(true);
  expect(d.role).toBe("owner");
  expect(d.canShare).toBe(false);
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
  expect(agentDetailOf(row(), owner, [], 0).revision.toolPolicy).toEqual({
    connections: {},
    tools: {},
  });
  expect("request" in d).toBe(false);
  for (const t of [d.agent.createdAt, d.agent.updatedAt, d.revision.createdAt])
    expect(t).toMatch(/Z$/);
});

test("an_archived_agent_reads_archived", () => {
  const d = agentDetailOf(row({ archived_at: T }), owner, [], 0);
  expect(accepts.personalAgentDetail(d)).toBe(true);
  expect(d.agent.state).toBe("archived");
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
  const d = agentDetailOf(row(), owner, [s], 0);
  expect(accepts.personalAgentDetail(d)).toBe(true);
  expect(d.routineCount).toBe(1);
});
