import type { ClientSchedule } from "../automations/member-schedule.js";
import type { Detail } from "../automations/member-view.js";
import { hashOf } from "../automations/render.js";
import type { Role, ShareRow } from "./shares.js";
import { type AgentSpend, isOverBudget } from "./spend.js";
import type { TurnPart } from "./turn-output.js";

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

/** S1: no revisions table; the digest covers what a run starts from. Memory notes are left out on purpose (AM1). */
export function agentRevisionDigest(a: Content): string {
  return hashOf([a.brief, a.tool_policy, a.monthly_budget_micros]);
}

/** S1: `rev_` plus the digest's first 24 characters. */
export function agentRevisionId(a: Content): string {
  return `rev_${agentRevisionDigest(a).slice(0, 24)}`;
}

/** Ends in `Z`, which the client's turn timestamps require. */
export const iso = (d: Date) => new Date(d).toISOString();

/** PostgreSQL refuses U+0000 in text and jsonb, and lone surrogates in jsonb. */
export const storable = (s: string) =>
  s.isWellFormed() && !s.includes("\u0000");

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

/** The client's PersonalAgentShare. */
export const shareOf = (s: ShareRow & { name: string }) => ({
  memberId: s.user_id,
  name: s.name,
  role: s.role,
  createdAt: iso(s.created_at),
});

export type PersonalAgentShare = ReturnType<typeof shareOf>;

export type AgentDetail = ReturnType<typeof agentDetailOf>;

/** The client's PersonalAgentDetail, sent whole: it casts the answer, so no field may rely on a default. */
export function agentDetailOf(
  a: AgentRow,
  owner: Person,
  routines: RoutineSummary[],
  openRequestCount: number,
  spend: AgentSpend,
  view: { role: Role; sharedWith: PersonalAgentShare[] },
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
    role: view.role,
    owner,
    sharedWith: view.sharedWith,
    routines,
    // B2: the owner's budget is the only one, so it is also the limit that applies.
    spend: {
      ...spend,
      budgetMicros: a.monthly_budget_micros,
      ownerBudgetMicros: a.monthly_budget_micros,
      adminBudgetMicros: null,
      overBudget: isOverBudget(a, spend),
    },
    openRequestCount,
    audience: { organization: false, autoAddOrganization: false, teams: [] },
    listed: true,
    canShare: false,
  } as const;
}

export type TurnRow = {
  id: string;
  agent_id: string;
  /** Null in the owner's own thread. */
  share_id: string | null;
  /** Set for a Run now. */
  routine_id: string | null;
  client_message_id: string;
  message: string;
  status: "running" | "succeeded" | "failed";
  reply: string | null;
  parts: TurnPart[] | null;
  error: string | null;
  token_id: string | null;
  created_at: Date;
  finished_at: Date | null;
};

/** The client's PersonalAgentChatTurn (parsed): its times take only a trailing `Z`; never the token id. */
export function turnOf(t: TurnRow) {
  return {
    id: t.id,
    clientMessageId: t.client_message_id,
    message: t.message,
    status: t.status,
    reply: t.reply,
    error: t.error,
    createdAt: iso(t.created_at),
    finishedAt: t.finished_at === null ? null : iso(t.finished_at),
    ...(t.parts?.length ? { parts: t.parts } : {}),
  };
}

export type Change =
  | {
      newRoutine: {
        name: string;
        instructions: string;
        schedule: ClientSchedule;
      };
    }
  | { routineId: string; active: false }
  | { brief: string }
  | { memoryNote: string };

export type RequestRow = {
  id: string;
  agent_id: string;
  turn_id: string;
  call_id: string;
  summary: string;
  change: Change;
  status: "pending" | "approved" | "denied";
  decided_by: string | null;
  decided_at: Date | null;
  created_at: Date;
};

/** The client's PersonalAgentRequest (PA:550-570), sent whole. S7: the agent asks, under the owner's id. */
export function requestOf(r: RequestRow, agent: AgentRow, owner: Person) {
  const pending = r.status === "pending";
  return {
    id: r.id,
    agentId: r.agent_id,
    kind: "change",
    status: r.status,
    requestedBy: { memberId: owner.memberId, name: agent.name },
    requestedByCaller: false,
    runId: null,
    connectionId: null,
    connectionName: null,
    toolName: null,
    toolTitle: null,
    summary: r.summary,
    change: r.change,
    decidedBy: r.decided_by === null ? null : owner,
    decidedAt: r.decided_at === null ? null : iso(r.decided_at),
    createdAt: iso(r.created_at),
    canDecide: pending ? ["approve", "deny"] : [],
  } as const;
}
