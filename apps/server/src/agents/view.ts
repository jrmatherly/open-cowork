import { z } from "zod";
import type { ClientSchedule } from "../automations/member-schedule.js";
import type { Detail } from "../automations/member-view.js";
import { hashOf } from "../automations/render.js";
import type { AgentImage } from "./images.js";
import type { Role, ShareRow } from "./shares.js";
import { type AgentSpend, isOverBudget } from "./spend.js";
import { refuses } from "./tool-scopes.js";
import type { TurnPart } from "./turn-output.js";

export type ToolPolicy = {
  connections: Record<string, string>;
  tools: Record<string, Record<string, string>>;
};

const Access = z.enum(["allow", "ask", "block"]);
const Key = z.string().trim().min(1).max(160);
/** The client's shape (personal-agents.ts), written by hand. */
export const ToolPolicyInput = z
  .strictObject({
    connections: z.record(Key, Access).optional(),
    tools: z
      .record(
        Key,
        z.record(
          z
            .string()
            .min(1)
            .max(128)
            .refine((n) => n.isWellFormed(), "Expected well-formed text"),
          Access,
        ),
      )
      .optional(),
  })
  .refine(
    (p) => {
      const tools = Object.values(p.tools ?? {});
      const blocked = [
        ...Object.values(p.connections ?? {}),
        ...tools.flatMap((t) => Object.values(t)),
      ].filter((a) => a !== "allow").length; // B5: ask acts as block.
      return (
        Object.keys(p.connections ?? {}).length <= 100 &&
        tools.length <= 100 &&
        tools.every((t) => Object.keys(t).length <= 200) &&
        blocked <= 200
      );
    },
    { message: "A tool policy names or blocks too many connections or tools." },
  );

/** Only what the person changed; null = back to the default. */
export type ToolPolicyChange = {
  connections: Record<string, string | null>;
  tools: Record<string, Record<string, string | null>>;
};

// Entries and Maps throughout: a connection or tool may be named like a property of Object.
const changed = (
  current: Record<string, string> = {},
  next: Record<string, string> = {},
): Record<string, string | null> => {
  const from = new Map(Object.entries(current));
  const to = new Map(Object.entries(next));
  return Object.fromEntries(
    [...new Set([...from.keys(), ...to.keys()])]
      .filter(
        (k) =>
          from.get(k) !== to.get(k) && (to.has(k) || !refuses(from.get(k))),
      )
      .map((k) => [k, to.get(k) ?? null]),
  );
};
const merged = (
  current: Record<string, string> = {},
  change: Record<string, string | null> = {},
): Record<string, string> =>
  Object.fromEntries(
    Object.entries({ ...current, ...change }).flatMap(([k, v]) =>
      v === null ? [] : [[k, v]],
    ),
  );
/** `fn` over each connection's tools on both sides; a connection left with none is dropped. */
const perConnection = <A, B, R extends object>(
  a: Record<string, A>,
  b: Record<string, B>,
  fn: (a: A | undefined, b: B | undefined) => R,
): Record<string, R> => {
  const [x, y] = [new Map(Object.entries(a)), new Map(Object.entries(b))];
  return Object.fromEntries(
    [...new Set([...x.keys(), ...y.keys()])]
      .map((c) => [c, fn(x.get(c), y.get(c))] as const)
      .filter(([, tools]) => Object.keys(tools).length > 0),
  );
};

/** A block or ask that `next` leaves out is no change: the copy is old, or the connection refuses the tool anyway. */
export const toolPolicyChange = (
  current: ToolPolicy,
  next: ToolPolicy,
): ToolPolicyChange => ({
  connections: changed(current.connections, next.connections),
  tools: perConnection(current.tools, next.tools, changed),
});

export const withToolPolicyChange = (
  current: ToolPolicy,
  change: ToolPolicyChange,
): ToolPolicy => ({
  connections: merged(current.connections, change.connections),
  tools: perConnection(current.tools, change.tools, merged),
});

export type AgentRow = {
  id: string;
  org_id: string;
  user_id: string;
  name: string;
  brief: string;
  tool_policy: ToolPolicy;
  /** Organization skills turned off, by name; one that left the catalogue stays, so it is still off if it comes back. */
  skills_off: string[];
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

/** S1: no revisions table; the digest covers what a run starts from. Memory notes are left out on purpose (AM1), and so are the skills that are off: a switch needs no approval. */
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
    canShare: view.role !== "collaborator" && a.archived_at === null,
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
  /** How many images it was sent with; outlives them. */
  image_count: number;
  /** Its model entry said the model takes no images. */
  text_only: boolean;
  /** Not a column: the images still stored. */
  attachments?: AgentImage[];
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
    ...(t.attachments?.length ? { attachments: t.attachments } : {}),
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
  | {
      routineId: string;
      name?: string;
      instructions?: string;
      schedule?: ClientSchedule;
      active?: boolean;
    }
  | { brief?: string; toolPolicy?: ToolPolicyChange }
  | { memoryNote: string };

export type RequestRow = {
  id: string;
  agent_id: string;
  /** Both null when a person asked instead of the agent. */
  turn_id: string | null;
  call_id: string | null;
  /** Null when the agent asked in the owner's own chat. */
  requested_by: string | null;
  /** True until the person whose chat it came from says yes; the owner never sees such a row. */
  awaiting_requester: boolean;
  summary: string;
  change: Change;
  status: "pending" | "approved" | "denied";
  decided_by: string | null;
  decided_at: Date | null;
  created_at: Date;
};

/** Whose answer the request needs next, or needed last. */
export const deciderOf = (r: RequestRow, agent: AgentRow) =>
  r.awaiting_requester ? r.requested_by : agent.user_id;

export type PersonalAgentRequestView = ReturnType<typeof requestOf>;

/** The client's PersonalAgentRequest (personal-agents.ts), sent whole. `people` holds everyone the row names. */
export function requestOf(
  r: RequestRow,
  agent: AgentRow,
  people: Map<string, Person>,
  viewerId: string,
) {
  const { change } = r;
  const canDecide =
    r.status === "pending" && deciderOf(r, agent) === viewerId
      ? (["approve", "deny"] as const)
      : [];
  // S7: until a person has said yes it is the agent asking, under the id of whose chat it is.
  const requestedBy: Person | undefined =
    r.requested_by === null || r.awaiting_requester
      ? { memberId: r.requested_by ?? agent.user_id, name: agent.name }
      : people.get(r.requested_by);
  return {
    id: r.id,
    agentId: r.agent_id,
    kind: "change",
    status: r.status,
    requestedBy,
    requestedByCaller: r.requested_by === viewerId,
    runId: null,
    connectionId: null,
    connectionName: null,
    toolName: null,
    toolTitle: null,
    summary: r.summary,
    // The card compares it with the current policy, so it must hold the whole policy.
    change:
      "toolPolicy" in change && change.toolPolicy !== undefined
        ? {
            ...change,
            toolPolicy: withToolPolicyChange(
              agent.tool_policy,
              change.toolPolicy,
            ),
          }
        : change,
    decidedBy: r.decided_by === null ? null : people.get(r.decided_by),
    decidedAt: r.decided_at === null ? null : iso(r.decided_at),
    createdAt: iso(r.created_at),
    canDecide,
  } as const;
}
