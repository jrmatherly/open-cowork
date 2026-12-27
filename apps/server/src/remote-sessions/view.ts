import {
  type RemoteSessionThreadStatus as ChangedThread,
  type CloudChatLiveReply,
  cloudChatModelIdSchema,
  type RemoteSessionPending as Pending,
  type RemoteSessionReadResult as ReadResult,
  type RemoteSessionThreadState as ThreadState,
} from "@open-cowork/contract";
import { storable } from "../agents/turn-output.js";
import type { EngineField, EngineMessage, EnginePart } from "./engine.js";

type PendingSummary = NonNullable<ChangedThread["pending"]>;
type Message = ReadResult["messages"][number];
/** F5: a user message lists its files; the client's download index is the position. */
type ReadMessage = Message & { files?: { name: string; mime: string }[] };

/** `sid` names a helper's session; absent means the row's own. */
export type EnginePending = { sid?: string } & (
  | { kind: "permission"; id: string; title: string; detail: string }
  | { kind: "question"; id: string; title: string; fields: EngineField[] }
);

/** Hand-written like C2's `TurnRow` (server code never imports kysely). */
export type RemoteSessionRow = {
  id: string;
  user_id: string;
  title: string;
  state: ThreadState;
  version: number;
  engine_created: boolean;
  queued_text: string | null;
  queued_message_id: string | null;
  queued_at: Date | null;
  last_message_id: string | null;
  delivered_at: Date | null;
  waiting_for: "permission" | "question" | null;
  pending: EnginePending[] | null;
  waiting_since: Date | null;
  message_count: number | null;
  preview: string | null;
  latest_step: string | null;
  error_code: string | null;
  error_message: string | null;
  observed_at: Date | null;
  cloud_chat: boolean;
  queued_agent: "build" | "plan" | null;
  queued_model: string | null;
  target: "cloud" | "desktop";
  runner_id: string | null;
  runner_label: string | null;
  claimed_at: Date | null;
  desktop_session_id: string | null;
  desktop_workspace_id: string | null;
  created_at: Date;
  updated_at: Date;
};

export type CloudRunStatus =
  | "queued"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "unknown";

/** F7: how a row that is no longer open ended its newest run. */
export const endStatusOf = (row: RemoteSessionRow) =>
  row.state === "idle"
    ? "completed"
    : row.error_code === "interrupted"
      ? "cancelled"
      : "failed";

/** F7: the newest run's status, read from its row. */
export function runStatusOf(row: RemoteSessionRow): CloudRunStatus {
  if (row.queued_text !== null || row.state === "starting") return "queued";
  if (row.state === "running" || row.state === "waiting") return row.state;
  return endStatusOf(row);
}

/** F8: an id the client's rule changes or rejects fails its whole composer or runs parse. */
export const validModelId = (id: string) =>
  cloudChatModelIdSchema.safeParse(id).data === id;

export type CloudRunRow = {
  id: string;
  message_id: string;
  user_id: string;
  model_id: string | null;
  status: CloudRunStatus | null;
  created_at: Date;
};

/** F7: c: `cloudChatRunsSchema`; a run with no stored status is the newest and reads the row. */
export function runsView(
  row: RemoteSessionRow,
  orgId: string,
  runs: CloudRunRow[],
) {
  const conversationId = `conv_${row.id.slice(4)}`;
  return {
    conversation: {
      id: conversationId,
      organizationId: orgId,
      createdBy: row.user_id,
      projectId: null,
      runtimeHome: "workerd" as const,
      nativeSessionId: row.id,
      visibility: "private" as const,
    },
    runs: runs.map((r) => ({
      id: r.id,
      conversationId,
      sessionId: row.id,
      messageId: r.message_id,
      requestedBy: r.user_id,
      computerId: null,
      computerLabel: null,
      bindingRevision: null,
      folder: null,
      ...(r.model_id !== null &&
        validModelId(r.model_id) && { modelId: r.model_id }),
      status: r.status ?? runStatusOf(row),
      createdAt: r.created_at.toISOString(),
    })),
  };
}

const TEXT_MAX = 20_000;
const QUESTIONS_MAX = 10;
const OPTIONS_MAX = 50;
const ITEMS_MAX = 5;
const DETAIL_MAX = 2_000;
const COMMAND_CUT = "\n[Cut here. See the whole command on that computer.]";
const UNSUPPORTED = new Set(["boolean", "number", "integer", "external"]);

// UTF-16 units, as the client's limits count them; never ends on half a surrogate pair.
const cut = (s: string, n: number) =>
  s.length > n ? s.slice(0, n).replace(/[\uD800-\uDBFF]$/, "") : s;
// As the reference client (HT/pending.ts:181): free text unless a field says no.
const customOf = (f: EngineField) =>
  f.type === "boolean"
    ? false
    : f.type === "number" || f.type === "integer"
      ? true
      : f.custom !== false;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
/** Cut to the contract's limit and made storable in jsonb; "" for a non-string. */
export const clip = (v: unknown, n: number) =>
  typeof v === "string" ? storable(cut(v, n)) : "";

function fieldOf(f: Record<string, unknown>): EngineField | null {
  if (typeof f.key !== "string" || typeof f.type !== "string") return null;
  const options = Array.isArray(f.options)
    ? f.options
        .flatMap((o) =>
          isRecord(o) &&
          typeof o.value === "string" &&
          typeof o.label === "string" &&
          o.label !== ""
            ? [
                {
                  value: clip(o.value, 2000),
                  label: clip(o.label, 240),
                  ...(typeof o.description === "string" && {
                    description: clip(o.description, 1000),
                  }),
                },
              ]
            : [],
        )
        .slice(0, OPTIONS_MAX)
    : undefined;
  return {
    key: clip(f.key, 240),
    type: clip(f.type, 60),
    title: clip(f.title, 240),
    ...(typeof f.description === "string" && {
      description: clip(f.description, 2000),
    }),
    ...(options !== undefined && { options }),
    ...(typeof f.custom === "boolean" && { custom: f.custom }),
  };
}

/**
 * FR-I3: the engine's request, parsed and clipped so it always stores and renders; null when
 * it can't be read. Visible fields only; `when` is ignored (shortcut: conditional fields
 * always show; follow HT/pending.ts:235-255 if a form uses `when`).
 */
export function pendingOf(
  kind: EnginePending["kind"],
  p: unknown,
): EnginePending | null {
  if (!isRecord(p) || typeof p.id !== "string" || p.id === "") return null;
  const id = clip(p.id, 240);
  if (kind === "permission") {
    const resources = Array.isArray(p.resources)
      ? p.resources.filter((r) => typeof r === "string")
      : [];
    return {
      kind,
      id,
      title: clip(p.action, 240),
      detail: clip(resources.join("\n"), 2000),
    };
  }
  if (!Array.isArray(p.fields)) return null;
  const fields: EngineField[] = [];
  for (const f of p.fields) {
    if (!isRecord(f)) return null;
    if (f.hidden === true) continue;
    const field = fieldOf(f);
    // Every visible field needs an answer, so the form can't be answered without this one.
    if (field === null) return null;
    fields.push(field);
  }
  // One past the limit, so formAnswer can tell the form is too long.
  return {
    kind,
    id,
    title: clip(p.title, 240),
    fields: fields.slice(0, QUESTIONS_MAX + 1),
  };
}

/** A request as the member's computer reports it, clipped, in the shape `pendingView` reads back. */
export function pendingFromDesktop(p: Pending): EnginePending {
  const id = p.requestId;
  if (p.kind === "permission") {
    // It takes its room before the detail does, since it is what the member approves; one that doesn't fit says so.
    const room = DETAIL_MAX - 1;
    const command =
      p.command === undefined
        ? ""
        : p.command.length <= room
          ? `\n${clip(p.command, room)}`
          : `\n${clip(p.command, room - COMMAND_CUT.length)}${COMMAND_CUT}`;
    return {
      kind: p.kind,
      id,
      title: clip(p.title, 240),
      detail: clip(p.detail, DETAIL_MAX - command.length) + command,
    };
  }
  return {
    kind: p.kind,
    id,
    title: "",
    fields: p.questions.slice(0, QUESTIONS_MAX).map((q, i) => ({
      key: String(i),
      type: q.multiple ? "multiselect" : "select",
      title: clip(q.header, 240),
      description: clip(q.question, 2000),
      options: q.options.slice(0, OPTIONS_MAX).map((o) => {
        const label = clip(o.label, 240);
        return {
          value: label,
          label,
          description: clip(o.description, 1000),
        };
      }),
      custom: q.custom,
    })),
  };
}

export function pendingView(p: EnginePending): Pending {
  const requestId = cut(p.id, 240);
  if (p.kind === "permission")
    return {
      kind: "permission",
      requestId,
      title: cut(p.title, 240) || "Permission",
      detail: cut(p.detail, 2000),
    };
  const questions = p.fields.slice(0, QUESTIONS_MAX).map((f) => ({
    header: cut(f.title, 240),
    question: cut(f.description ?? f.title, 2000),
    options: (f.options ?? [])
      .filter((o) => o.label !== "")
      .slice(0, OPTIONS_MAX)
      .map((o) => ({
        label: cut(o.label, 240),
        description: cut(o.description ?? "", 1000),
      })),
    multiple: f.type === "multiselect",
    custom: customOf(f),
  }));
  // The client needs at least one question; formAnswer refuses this form.
  if (questions.length === 0)
    questions.push({
      header: cut(p.title, 240),
      question: "This step can't be answered from here.",
      options: [],
      multiple: false,
      custom: false,
    });
  return { kind: "question", requestId, questions };
}

export function pendingSummary(p: EnginePending): PendingSummary {
  const v = pendingView(p);
  if (v.kind === "permission")
    return { kind: "permission", requestId: v.requestId, title: v.title };
  // pendingView always yields at least one question.
  const q = v.questions[0] as (typeof v.questions)[number];
  return {
    kind: "question",
    requestId: v.requestId,
    question: q.question,
    options: q.options.map((o) => o.label),
    multiple: q.multiple,
    custom: q.custom,
    questionCount: v.questions.length,
  };
}

/** Maps answers[i] (labels) to field i's option values. */
export function formAnswer(
  p: Extract<EnginePending, { kind: "question" }>,
  answers: string[][],
):
  | { ok: true; answer: Record<string, unknown> }
  | { ok: false; code: "answer_unsupported" | "invalid_answer" } {
  if (
    p.fields.length === 0 ||
    // The view shows at most 10 questions, so a longer form can't be answered whole.
    p.fields.length > QUESTIONS_MAX ||
    p.fields.some((f) => UNSUPPORTED.has(f.type))
  )
    return { ok: false, code: "answer_unsupported" };
  if (answers.length !== p.fields.length)
    return { ok: false, code: "invalid_answer" };
  const answer: Record<string, unknown> = {};
  for (const [i, f] of p.fields.entries()) {
    const labels = answers[i] ?? [];
    if (labels.length === 0) return { ok: false, code: "invalid_answer" };
    const values = labels.map(
      (label) =>
        f.options?.find((o) => o.label === label)?.value ??
        (customOf(f) ? label : undefined),
    );
    if (values.some((v) => v === undefined))
      return { ok: false, code: "invalid_answer" };
    answer[f.key] = f.type === "multiselect" ? values : (values[0] ?? "");
  }
  return { ok: true, answer };
}

const errorOf = (row: RemoteSessionRow) =>
  row.error_code === null
    ? null
    : {
        code: cut(row.error_code, 60),
        message: cut(row.error_message || row.error_code, 2000),
      };

// Engine messages are cast, not parsed: tolerate unknown types and missing fields.
const partsOf = (m: EngineMessage): EnginePart[] =>
  m.type === "assistant" && Array.isArray(m.content) ? m.content : [];
const textOf = (m: EngineMessage): string =>
  m.type === "user"
    ? typeof m.text === "string"
      ? m.text
      : ""
    : partsOf(m)
        .flatMap((p) =>
          p?.type === "text" && typeof p.text === "string" ? [p.text] : [],
        )
        .join("\n\n");
const LIVE_TEXT_MAX = 32_768;
const LIVE_ID = /^msg_[a-zA-Z0-9_-]{1,236}$/;
const NO_LIVE: CloudChatLiveReply = { cursor: "0", reply: null };

/** F9: the newest assistant message while it runs and has text; c: `cloudChatLiveReplySchema`. */
export function liveReply(m: EngineMessage | undefined): CloudChatLiveReply {
  if (
    m?.type !== "assistant" ||
    m.time?.completed !== undefined ||
    typeof m.id !== "string" ||
    !LIVE_ID.test(m.id)
  )
    return NO_LIVE;
  const text = cut(textOf(m), LIVE_TEXT_MAX);
  if (text === "") return NO_LIVE;
  return {
    cursor: `${m.id.slice(-40)}-${text.length.toString(36)}`,
    reply: { messageId: m.id, text },
  };
}

const isTurn = (m: EngineMessage) =>
  m?.type === "user" || m?.type === "assistant";

/** user and assistant messages only, oldest first, at most `limit` (the newest). */
export function readResult(
  row: RemoteSessionRow,
  msgs: EngineMessage[],
  limit: number,
): ReadResult {
  const messages: ReadMessage[] = msgs
    .filter(isTurn)
    .slice(0, limit)
    .reverse()
    .map((m) => {
      const text = textOf(m);
      return {
        id: cut(String(m.id), 240),
        role: m.type as "user" | "assistant",
        createdAt: typeof m.time?.created === "number" ? m.time.created : null,
        text: cut(text, TEXT_MAX),
        truncated: text.length > TEXT_MAX,
        toolCalls: [],
        error: null,
        ...(m.type === "user" && m.files !== undefined && { files: m.files }),
      };
    });
  const items = (row.pending ?? []).slice(0, ITEMS_MAX).map(pendingView);
  return {
    title: cut(row.title, 240),
    status: row.state === "starting" ? "running" : row.state,
    waitingFor: row.waiting_for,
    lastError: errorOf(row),
    messageCount: messages.length,
    from: "end",
    messages,
    nextCursor: null,
    pending: items[0] ?? null,
    pendingItems: items,
  };
}

const ASLEEP_NOTICE =
  "Your cloud computer is asleep. Send a message to wake it. Earlier messages show once it starts.";

/** A cloud chat's page while the pod sleeps: the desktop blocks its composer on any read error. */
export function asleepPage(row: RemoteSessionRow, limit: number): ReadResult {
  const notice = {
    id: "ocw_asleep",
    role: "assistant" as const,
    createdAt: null,
    text: ASLEEP_NOTICE,
    truncated: false,
    toolCalls: [],
    error: null,
  };
  return { ...readResult(row, [], limit), messageCount: 1, messages: [notice] };
}

/** Changed thread from the row; `pendingDetail` only when asked. */
export function threadOf(
  row: RemoteSessionRow,
  includeDetail: boolean,
): ChangedThread {
  const first = row.pending?.[0];
  return {
    ref: row.id,
    changed: true,
    version: String(row.version),
    target: row.target,
    state: row.state,
    waitingFor: row.waiting_for,
    title: cut(row.title, 240),
    computerId: row.runner_id,
    computerLabel: row.runner_label,
    sessionId: row.id,
    workspaceId: row.desktop_workspace_id,
    messageCount: row.message_count,
    preview: row.preview === null ? null : cut(row.preview, 280),
    latestStep: row.latest_step === null ? null : cut(row.latest_step, 240),
    error: errorOf(row),
    observedAt: row.observed_at?.getTime() ?? null,
    pending: first ? pendingSummary(first) : null,
    ...(includeDetail && { pendingDetail: first ? pendingView(first) : null }),
  };
}

export function unknownThread(ref: string): ChangedThread {
  return {
    ref,
    changed: true,
    version: "0",
    target: "cloud",
    state: "error",
    waitingFor: null,
    title: null,
    computerId: null,
    computerLabel: null,
    sessionId: ref,
    workspaceId: null,
    messageCount: null,
    preview: null,
    latestStep: null,
    error: { code: "unknown_session", message: "No such task." },
    observedAt: null,
    pending: null,
  };
}

/** From a newest-first page: last assistant text, last tool step, user+assistant count. */
export function summaryOf(msgs: EngineMessage[]): {
  preview: string | null;
  latestStep: string | null;
  messageCount: number;
} {
  let preview: string | null = null;
  let latestStep: string | null = null;
  for (const m of msgs) {
    if (m?.type !== "assistant") continue;
    const text = textOf(m);
    if (preview === null && text !== "") preview = storable(cut(text, 280));
    const tool = partsOf(m).findLast((p) => p?.type === "tool");
    if (latestStep === null && tool?.type === "tool") {
      const step = tool.state?.title || tool.name;
      if (typeof step === "string" && step !== "")
        latestStep = storable(cut(step, 240));
    }
    if (preview !== null && latestStep !== null) break;
  }
  return { preview, latestStep, messageCount: msgs.filter(isTurn).length };
}
