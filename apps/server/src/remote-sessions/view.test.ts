import { accepts } from "@open-cowork/contract";
import { expect, test } from "vitest";
import type { EngineForm, EngineMessage } from "./engine.js";
import {
  type EnginePending,
  formAnswer,
  pendingOf,
  pendingSummary,
  pendingView,
  type RemoteSessionRow,
  readResult,
  summaryOf,
  threadOf,
  unknownThread,
} from "./view.js";

const T = new Date("2026-12-15T09:00:00.000Z");
const SID = "ses_0123456789abcdef0123";

const row = (over: Partial<RemoteSessionRow> = {}): RemoteSessionRow => ({
  id: SID,
  user_id: "u1",
  title: "Tidy the repo",
  state: "running",
  version: 3,
  engine_created: true,
  queued_text: null,
  queued_message_id: null,
  queued_at: null,
  last_message_id: null,
  delivered_at: null,
  waiting_for: null,
  pending: null,
  waiting_since: null,
  message_count: null,
  preview: null,
  latest_step: null,
  error_code: null,
  error_message: null,
  observed_at: null,
  cloud_chat: false,
  queued_agent: null,
  queued_model: null,
  target: "cloud",
  runner_id: null,
  runner_label: null,
  claimed_at: null,
  desktop_session_id: null,
  desktop_workspace_id: null,
  created_at: T,
  updated_at: T,
  ...over,
});

/** A whole status answer around one thread, the only way the client parses one. */
const statusOk = (thread: unknown) =>
  accepts.remoteSessionStatusResult({ threads: [thread], retryAfterMs: null });

const form: EngineForm = {
  id: "frm_1",
  title: "Pick",
  fields: [
    {
      key: "q0",
      type: "select",
      title: "Colour",
      description: "Which colour?",
      custom: false,
      options: [
        { value: "r", label: "Red" },
        { value: "g", label: "Green", description: "the green one" },
      ],
    },
    {
      key: "q1",
      type: "multiselect",
      title: "Sizes",
      options: [
        { value: "s", label: "Small" },
        { value: "l", label: "Large" },
      ],
      custom: true,
    },
  ],
};
type Question = Extract<EnginePending, { kind: "question" }>;
const asked = (f: unknown) => pendingOf("question", f) as Question;
const question = asked(form);

test("a_permission_maps_to_pending_and_summary", () => {
  const p = pendingOf("permission", {
    id: "per_1",
    action: "bash",
    resources: ["rm -rf build", "ls"],
  }) as EnginePending;
  expect(p).toEqual({
    kind: "permission",
    id: "per_1",
    title: "bash",
    detail: "rm -rf build\nls",
  });
  const view = pendingView(p);
  expect(accepts.remoteSessionPending(view)).toBe(true);
  expect(view).toMatchObject({ requestId: "per_1", title: "bash" });
  const summary = pendingSummary(p);
  expect(summary).toEqual({
    kind: "permission",
    requestId: "per_1",
    title: "bash",
  });
  const thread = threadOf(
    row({ state: "waiting", waiting_for: "permission", pending: [p] }),
    true,
  );
  expect(statusOk(thread)).toBe(true);
  expect(thread.pending).toEqual(summary);
  expect(thread.pendingDetail).toEqual(view);
});

test("a_two_field_form_maps_to_two_questions", () => {
  const view = pendingView(question);
  expect(accepts.remoteSessionPending(view)).toBe(true);
  expect(view).toEqual({
    kind: "question",
    requestId: "frm_1",
    questions: [
      {
        header: "Colour",
        question: "Which colour?",
        options: [
          { label: "Red", description: "" },
          { label: "Green", description: "the green one" },
        ],
        multiple: false,
        custom: false,
      },
      {
        header: "Sizes",
        question: "Sizes",
        options: [
          { label: "Small", description: "" },
          { label: "Large", description: "" },
        ],
        multiple: true,
        custom: true,
      },
    ],
  });
  const summary = pendingSummary(question);
  expect(summary).toEqual({
    kind: "question",
    requestId: "frm_1",
    question: "Which colour?",
    options: ["Red", "Green"],
    multiple: false,
    custom: false,
    questionCount: 2,
  });
  expect(
    statusOk(threadOf(row({ state: "waiting", pending: [question] }), false)),
  ).toBe(true);
});

test("hidden_fields_are_left_out", () => {
  const p = asked({
    ...form,
    fields: [
      ...form.fields,
      { key: "q2", type: "text", title: "Secret", hidden: true },
    ],
  });
  const view = pendingView(p);
  expect(accepts.remoteSessionPending(view)).toBe(true);
  expect(view.kind === "question" && view.questions.length).toBe(2);

  // Every field hidden still gives the client a question it can show.
  const none = asked({
    id: "frm_2",
    title: "Nothing to ask",
    fields: [{ key: "q0", type: "text", title: "x", hidden: true }],
  });
  expect(accepts.remoteSessionPending(pendingView(none))).toBe(true);
  expect(
    statusOk(threadOf(row({ state: "waiting", pending: [none] }), true)),
  ).toBe(true);
  expect(formAnswer(none as typeof question, [["x"]])).toEqual({
    ok: false,
    code: "answer_unsupported",
  });
});

test("labels_map_to_values_and_multiselect_to_arrays", () => {
  const answers = [["Green"], ["Small", "Huge"]];
  expect(
    accepts.remoteSessionAnswer({
      kind: "question",
      requestId: "frm_1",
      answers,
    }),
  ).toBe(true);
  expect(formAnswer(question, answers)).toEqual({
    ok: true,
    answer: { q0: "g", q1: ["s", "Huge"] },
  });
});

test("a_boolean_field_is_answer_unsupported", () => {
  for (const type of ["boolean", "number", "integer", "external"]) {
    const p = asked({
      id: "frm_3",
      title: "t",
      fields: [{ key: "q0", type, title: "Sure?" }],
    });
    expect(formAnswer(p, [["Yes"]])).toEqual({
      ok: false,
      code: "answer_unsupported",
    });
  }
});

test("an_unknown_label_is_invalid_unless_custom", () => {
  expect(formAnswer(question, [["Blue"], ["Small"]])).toEqual({
    ok: false,
    code: "invalid_answer",
  });
  expect(formAnswer(question, [["Red"], ["Tiny"]])).toEqual({
    ok: true,
    answer: { q0: "r", q1: ["Tiny"] },
  });
  expect(formAnswer(question, [["Red"]])).toEqual({
    ok: false,
    code: "invalid_answer",
  });
});

// Newest first, as the engine answers.
const page: EngineMessage[] = [
  { type: "idle", id: "i1", time: { created: 5 }, outcome: "done" },
  {
    type: "assistant",
    id: "a2",
    time: { created: 4 },
    content: [
      { type: "reasoning", text: "hm" },
      {
        type: "tool",
        id: "t1",
        name: "bash",
        state: { status: "completed" },
      },
      { type: "text", text: "Done." },
    ],
  },
  { type: "user", id: "msg_2", time: { created: 3 }, text: "Go on" },
  {
    type: "assistant",
    id: "a1",
    time: { created: 2 },
    content: [{ type: "text", text: "Hi" }],
  },
  { type: "user", id: "msg_1", time: { created: 1 }, text: "Hello" },
];

test("read_keeps_user_and_assistant_oldest_first", () => {
  const unknown = [
    { type: "compaction", id: "c1", time: { created: 6 } },
    {
      type: "assistant",
      id: "a3",
      time: { created: 5 },
      content: [{ type: "image", url: "x" }],
    },
  ] as unknown as EngineMessage[];
  const r = readResult(row(), [...unknown, ...page], 100);
  expect(accepts.remoteSessionReadResult(r)).toBe(true);
  expect(r.messages.map((m) => [m.id, m.role, m.text])).toEqual([
    ["msg_1", "user", "Hello"],
    ["a1", "assistant", "Hi"],
    ["msg_2", "user", "Go on"],
    ["a2", "assistant", "Done."],
    ["a3", "assistant", ""],
  ]);
  expect(r.messageCount).toBe(5);
  expect(readResult(row(), page, 2).messages.map((m) => m.id)).toEqual([
    "msg_2",
    "a2",
  ]);
  expect(readResult(row({ state: "starting" }), [], 30).status).toBe("running");
});

test("read_cuts_text_at_20000_and_marks_truncated", () => {
  const long: EngineMessage[] = [
    {
      type: "user",
      id: "msg_1",
      time: { created: 1 },
      text: "x".repeat(25_000),
    },
  ];
  const r = readResult(row(), long, 30);
  expect(accepts.remoteSessionReadResult(r)).toBe(true);
  expect(r.messages[0]?.text.length).toBe(20_000);
  expect(r.messages[0]?.truncated).toBe(true);
});

test("a_thread_in_error_carries_code_and_message", () => {
  const r = row({
    state: "error",
    error_code: "workspace_gone",
    error_message: "The workspace was removed.",
  });
  const thread = threadOf(r, false);
  expect(statusOk(thread)).toBe(true);
  expect(thread.error).toEqual({
    code: "workspace_gone",
    message: "The workspace was removed.",
  });
  const read = readResult(r, [], 30);
  expect(accepts.remoteSessionReadResult(read)).toBe(true);
  expect(read.lastError).toEqual(thread.error);
});

test("a_desktop_thread_names_its_computer", () => {
  const thread = threadOf(
    row({
      target: "desktop",
      runner_id: "r1",
      runner_label: "Studio",
      desktop_workspace_id: "ws_1",
      desktop_session_id: "native_1",
    }),
    true,
  );
  expect(statusOk(thread)).toBe(true);
  expect(thread).toMatchObject({
    ref: SID,
    target: "desktop",
    sessionId: SID,
    computerId: "r1",
    computerLabel: "Studio",
    workspaceId: "ws_1",
  });
  expect(threadOf(row(), true)).toMatchObject({
    target: "cloud",
    sessionId: SID,
    computerId: null,
    computerLabel: null,
    workspaceId: null,
  });
});

test("unknown_thread_is_error_unknown_session", () => {
  const thread = unknownThread("ses_nope");
  expect(statusOk(thread)).toBe(true);
  expect(thread).toMatchObject({
    ref: "ses_nope",
    version: "0",
    state: "error",
    error: { code: "unknown_session", message: "No such task." },
  });
});

test("observedAt_is_epoch_ms", () => {
  const thread = threadOf(
    row({ observed_at: T, preview: "p", latest_step: "s", message_count: 4 }),
    false,
  );
  expect(statusOk(thread)).toBe(true);
  expect(thread.observedAt).toBe(T.getTime());
  expect(thread.version).toBe("3");
});

test("summary_takes_the_newest_text_and_tool_step", () => {
  expect(summaryOf(page)).toEqual({
    preview: "Done.",
    latestStep: "bash",
    messageCount: 4,
  });
  const titled: EngineMessage[] = [
    {
      type: "assistant",
      id: "a1",
      time: { created: 1 },
      content: [
        {
          type: "tool",
          id: "t1",
          name: "bash",
          state: { status: "running", title: "ls -la" },
        },
        { type: "text", text: "y".repeat(400) },
      ],
    },
  ];
  const s = summaryOf(titled);
  expect(s.latestStep).toBe("ls -la");
  expect(s.preview?.length).toBe(280);
  expect(summaryOf([])).toEqual({
    preview: null,
    latestStep: null,
    messageCount: 0,
  });
});

test("a_field_without_custom_takes_typed_answers", () => {
  const p = asked({
    id: "frm_4",
    title: "t",
    fields: [
      {
        key: "q0",
        type: "select",
        title: "Name",
        options: [{ value: "a", label: "Ann" }],
      },
    ],
  }) as Extract<EnginePending, { kind: "question" }>;
  const view = pendingView(p);
  expect(accepts.remoteSessionPending(view)).toBe(true);
  expect(view.kind === "question" && view.questions[0]?.custom).toBe(true);
  expect(formAnswer(p, [["Bob"]])).toEqual({
    ok: true,
    answer: { q0: "Bob" },
  });
});

test("a_request_that_does_not_parse_is_null", () => {
  const field = { key: "q0", type: "text", title: "Why?" };
  for (const bad of [
    null,
    "frm_1",
    { title: "no id", fields: [field] },
    { id: "", fields: [field] },
    { id: "frm_1", title: "no fields" },
    { id: "frm_1", fields: [field, "not a field"] },
    { id: "frm_1", fields: [{ type: "text", title: "no key" }] },
    { id: "frm_1", fields: [{ key: "q0", title: "no type" }] },
  ])
    expect(pendingOf("question", bad)).toBeNull();
  expect(pendingOf("permission", { action: "bash" })).toBeNull();
  // Display fields may be missing: the view has its own fallbacks.
  const p = pendingOf("permission", { id: "per_1" }) as EnginePending;
  expect(p).toEqual({ kind: "permission", id: "per_1", title: "", detail: "" });
  expect(accepts.remoteSessionPending(pendingView(p))).toBe(true);
  const f = asked({ id: "frm_1", fields: [{ key: "q0", type: "text" }] });
  expect(f).toEqual({
    kind: "question",
    id: "frm_1",
    title: "",
    fields: [{ key: "q0", type: "text", title: "" }],
  });
});

test("stored_strings_are_clipped_and_storable", () => {
  const nul = "a\u0000b";
  const lone = "c\uD800d";
  const p = asked({
    id: `frm_${nul}`,
    title: "t".repeat(300),
    fields: [
      {
        key: "q0",
        type: "select",
        title: nul,
        description: lone,
        options: [
          ...Array.from({ length: 60 }, (_, i) => ({
            value: `v${i}`,
            label: `L${i}`,
          })),
        ],
      },
    ],
  });
  expect(p.id).toBe("frm_ab");
  expect(p.title).toBe("t".repeat(240));
  expect(p.fields[0]).toMatchObject({ title: "ab", description: "c�d" });
  expect(p.fields[0]?.options).toHaveLength(50);
  // A cut that splits a surrogate pair is made whole.
  const split = asked({
    id: "frm_2",
    title: `${"t".repeat(239)}\u{1F600}`,
    fields: [],
  });
  expect(split.title.isWellFormed()).toBe(true);
  const perm = pendingOf("permission", {
    id: "per_1",
    action: nul,
    resources: ["x".repeat(3000), 5],
  }) as Extract<EnginePending, { kind: "permission" }>;
  expect(perm.title).toBe("ab");
  expect(perm.detail).toHaveLength(2000);
});

test("an_empty_answer_list_is_invalid", () => {
  expect(formAnswer(question, [[], ["Small"]])).toEqual({
    ok: false,
    code: "invalid_answer",
  });
});

test("a_form_with_more_than_10_visible_fields_is_answer_unsupported", () => {
  const fields = Array.from({ length: 12 }, (_, i) => ({
    key: `q${i}`,
    type: "text",
    title: `Q${i}`,
  }));
  const p = asked({ id: "frm_1", title: "Long", fields });
  const view = pendingView(p);
  expect(accepts.remoteSessionPending(view)).toBe(true);
  expect(view.kind === "question" && view.questions).toHaveLength(10);
  expect(formAnswer(p, Array(10).fill(["x"]))).toEqual({
    ok: false,
    code: "answer_unsupported",
  });
  const ten = asked({ id: "frm_2", title: "Ten", fields: fields.slice(0, 10) });
  expect(formAnswer(ten, Array(10).fill(["x"]))).toMatchObject({ ok: true });
});

test("a_preview_and_step_are_storable", () => {
  const s = summaryOf([
    {
      type: "assistant",
      id: "a1",
      time: { created: 1 },
      content: [
        { type: "tool", id: "t1", name: "b\u0000sh", state: { status: "x" } },
        { type: "text", text: "Do\u0000ne" },
      ],
    },
  ]);
  expect(s).toMatchObject({ preview: "Done", latestStep: "bsh" });
});
