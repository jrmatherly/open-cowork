import type { Detail } from "../automations/member-view.js";
import { hashOf } from "../automations/render.js";

export type ToolPolicy = {
  connections: Record<string, string>;
  tools: Record<string, Record<string, string>>;
};

export type AgentRow = {
  id: string;
  org_id: string;
  user_id: string;
  name: string;
  brief: string;
  tool_policy: ToolPolicy;
  monthly_budget_micros: number | null;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

export type Person = { memberId: string; name: string };

export type RoutineSummary = {
  id: string;
  name: string;
  state: string;
  schedule: unknown;
  nextDueAt: string | null;
  latestRun: {
    id: string;
    status: string;
    createdAt: string;
    finishedAt: string | null;
  } | null;
};

type Content = Pick<
  AgentRow,
  "brief" | "tool_policy" | "monthly_budget_micros"
>;

/** S1: no revisions table; the digest covers what a run starts from. */
export function agentRevisionDigest(a: Content): string {
  return hashOf([a.brief, a.tool_policy, a.monthly_budget_micros]);
}

/** S1: `rev_` plus the digest's first 24 characters. */
export function agentRevisionId(a: Content): string {
  return `rev_${agentRevisionDigest(a).slice(0, 24)}`;
}

/** Ends in `Z`, which the client's turn timestamps require. */
export const iso = (d: Date) => new Date(d).toISOString();

const isoMs = (ms: number | null) => (ms === null ? null : iso(new Date(ms)));

/** C1's detail (epoch ms) as the agent's routine summary (ISO strings). */
export function routineSummaryOf(d: Detail): RoutineSummary {
  const run = d.latestRun;
  return {
    id: d.automation.id,
    name: d.automation.name,
    state: d.automation.state,
    schedule: d.revision.schedule,
    nextDueAt: isoMs(d.automation.nextDueAt),
    latestRun:
      run === null
        ? null
        : {
            id: run.id,
            status: run.status,
            createdAt: iso(new Date(run.createdAt)),
            finishedAt: isoMs(run.finishedAt),
          },
  };
}

export type AgentDetail = ReturnType<typeof agentDetailOf>;

/** The client's PersonalAgentDetail, sent whole: it casts the answer, so no field may rely on a default. */
export function agentDetailOf(
  a: AgentRow,
  owner: Person,
  routines: RoutineSummary[],
  openRequestCount: number,
) {
  const digest = agentRevisionDigest(a);
  const revisionId = `rev_${digest.slice(0, 24)}`;
  return {
    agent: {
      id: a.id,
      organizationId: a.org_id,
      ownerMemberId: a.user_id,
      memberId: null,
      name: a.name,
      state: a.archived_at === null ? "active" : "archived",
      currentRevisionId: revisionId,
      createdAt: iso(a.created_at),
      updatedAt: iso(a.updated_at),
      archivedAt: a.archived_at === null ? null : iso(a.archived_at),
      pausedAt: null,
    },
    revision: {
      id: revisionId,
      agentId: a.id,
      version: 1,
      brief: a.brief,
      toolPolicy: a.tool_policy,
      defaultExecutionTarget: "cloud",
      monthlyBudgetMicros: a.monthly_budget_micros,
      digest,
      createdAt: iso(a.updated_at),
    },
    routineCount: routines.filter((r) => r.state !== "archived").length,
    role: "owner",
    owner,
    sharedWith: [],
    routines,
    spend: {
      monthMicros: 0,
      unpricedTokens: 0,
      budgetMicros: null,
      ownerBudgetMicros: a.monthly_budget_micros,
      adminBudgetMicros: null,
      overBudget: false,
    },
    openRequestCount,
    audience: { organization: false, autoAddOrganization: false, teams: [] },
    listed: true,
    canShare: false,
  } as const;
}
