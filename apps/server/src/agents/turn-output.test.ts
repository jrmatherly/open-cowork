import { accepts } from "@open-cowork/contract";
import { describe, expect, it } from "vitest";
import { parseTurnOutput } from "./turn-output.js";

// Lines measured on OpenCode 2.5.1 with a stub model (plan, "Turn runner").
const STEP_START =
  '{"type":"step_start","timestamp":1797367220877,"sessionID":"ses_c0ncurrent0000000000000001","part":{"id":"prt_27b6f4a8d001M9hJqJ2Vv4032k","sessionID":"ses_c0ncurrent0000000000000001","messageID":"msg_27b6f3ec6001h81r52IbOOvw1c","type":"step-start"}}';
const STEP_FINISH =
  '{"type":"step_finish","timestamp":1797367220892,"sessionID":"ses_c0ncurrent0000000000000001","part":{"id":"prt_27b6f4a9c001eDtwHDtQZXvbQA","sessionID":"ses_c0ncurrent0000000000000001","messageID":"msg_27b6f3ec6001h81r52IbOOvw1c","type":"step-finish","reason":"stop","cost":0,"tokens":{"input":11,"output":7,"reasoning":0,"cache":{"read":0,"write":0}}}}';
const RETRY =
  '{"type":"retry","timestamp":1797367100683,"sessionID":"ses_1b4e28ba2fa1411d8a0d3f6f0b9c7e55","messageID":"msg_27b6d7502001Y26qR2IS1lbwKX","attempt":2,"nextRetryAt":1797367103015,"error":{"type":"provider.internal","message":"stub boom","status":500,"response":{"body":"{\\"error\\":{\\"message\\":\\"stub boom\\",\\"type\\":\\"server_error\\"}}"}}}';
const ERROR =
  '{"type":"error","timestamp":1797367180197,"sessionID":"ses_1b4e28ba2fa1411d8a0d3f6f0b9c7e55","error":{"type":"provider.internal","message":"stub boom","status":500,"response":{"body":"{\\"error\\":{\\"message\\":\\"stub boom\\",\\"type\\":\\"server_error\\"}}"}}}';
// Measured on OpenCode 2.6.4.
const REFUSED =
  '{"type":"error","timestamp":1797994914925,"sessionID":"ses_c02a3d81e813685573bafec3a960edfc","error":{"type":"provider.invalid-request","message":"this model does not support image input","status":400,"response":{"body":"{\\"error\\":{\\"message\\":\\"this model does not support image input\\",\\"type\\":\\"invalid_request_error\\"}}"}}}';
const UNREADABLE =
  '{"type":"error","timestamp":1797994914504,"sessionID":"ses_9cfb65c1ee965a8aa1bbf49be4303a8a","error":{"type":"unknown","message":"Image could not be decoded: broken.png"}}';
const PROPOSE =
  '{"type":"tool_use","timestamp":1797371913940,"sessionID":"ses_plug3","part":{"partID":"prt_27bb6e6d1001VqsAXGKDf5f08n","sessionID":"ses_plug3","messageID":"msg_27bb6e6c8001el3v5AXK8pZwqj","type":"tool","id":"call_1","tool":"agent_propose_routine","state":{"status":"completed","input":{"name":"Morning digest","instructions":"Summarise my inbox.","schedule":{"kind":"daily","hour":9,"minute":0,"timezone":"America/Chicago"}},"output":"Sent to the owner to approve.","title":"agent_propose_routine","metadata":{"metadata":{"truncated":false},"content":[{"type":"text","text":"Sent to the owner to approve."}],"providerCall":{"executed":false},"providerResult":{"executed":false},"rawInput":"{\\"name\\":\\"Morning digest\\",\\"instructions\\":\\"Summarise my inbox.\\",\\"schedule\\":{\\"kind\\":\\"daily\\",\\"hour\\":9,\\"minute\\":0,\\"timezone\\":\\"America/Chicago\\"}}"},"time":{"start":1797371913937,"end":1797371913940}}}}';
const PROPOSE_INPUT = {
  name: "Morning digest",
  instructions: "Summarise my inbox.",
  schedule: { kind: "daily", hour: 9, minute: 0, timezone: "America/Chicago" },
};

const text = (t: string) =>
  JSON.stringify({ type: "text", part: { type: "text", text: t } });
const tool = (id: string, state: Record<string, unknown>) =>
  JSON.stringify({
    type: "tool_use",
    part: { type: "tool", id, tool: "agent_set_brief", state },
  });

const fixtures: Record<string, string> = {
  plain: [STEP_START, text("Hello"), STEP_FINISH].join("\n"),
  two: [text("A"), text("B")].join("\n"),
  propose: PROPOSE,
  toolError: tool("call_2", {
    status: "error",
    input: { brief: "x" },
    error: "boom",
  }),
  error: [STEP_START, RETRY, RETRY, ERROR].join("\n"),
  junk: [
    text("A"),
    "WARN something",
    "",
    '{"type":"text"',
    "[1,2]",
    '"x"',
    '{"type":"tool_use","part":{}}',
    '{"type":"text","part":{"text":5}}',
    text("B"),
  ].join("\n"),
  many: Array.from({ length: 300 }, (_, i) =>
    tool(`call_${i}`, { status: "completed", input: {}, output: "ok" }),
  ).join("\n"),
  bigOutput: tool("call_big", {
    status: "completed",
    input: {},
    output: "x".repeat(50_000),
  }),
  bigText: text("y".repeat(30_000)),
  repeated: [
    tool("call_1", { status: "running", input: {} }),
    tool("call_1", {
      status: "completed",
      input: { brief: "b" },
      output: "done",
    }),
  ].join("\n"),
};

describe("parseTurnOutput", () => {
  it("a_plain_reply", () => {
    const out = parseTurnOutput(fixtures.plain as string);
    expect(out).toEqual({
      reply: "Hello",
      parts: [{ type: "text", text: "Hello" }],
      calls: [],
      error: null,
      errorType: null,
      errorStatus: null,
    });
  });

  it("two_text_parts_join_with_a_blank_line", () => {
    expect(parseTurnOutput(fixtures.two as string).reply).toBe("A\n\nB");
  });

  it("a_completed_tool_call", () => {
    const out = parseTurnOutput(fixtures.propose as string);
    expect(out.parts).toEqual([
      {
        type: "tool",
        id: "call_1",
        name: "agent_propose_routine",
        status: "completed",
        title: "agent_propose_routine",
        input: JSON.stringify(PROPOSE_INPUT),
        output: "Sent to the owner to approve.",
        error: null,
        truncated: false,
      },
    ]);
    expect(out.calls).toEqual([
      { id: "call_1", tool: "agent_propose_routine", input: PROPOSE_INPUT },
    ]);
    expect(out.reply).toBeNull();
  });

  it("a_tool_call_that_did_not_complete_is_a_part_but_not_a_call", () => {
    const out = parseTurnOutput(fixtures.toolError as string);
    expect(out.parts).toHaveLength(1);
    expect(out.parts[0]).toMatchObject({
      type: "tool",
      status: "error",
      error: "boom",
      output: null,
    });
    expect(out.calls).toEqual([]);
  });

  it("an_error_line_sets_error", () => {
    const out = parseTurnOutput(fixtures.error as string);
    expect(out.error).toBe("stub boom");
    expect(out.reply).toBeNull();
  });

  it("the_error_type_is_read_from_the_output", () => {
    expect(parseTurnOutput(REFUSED)).toMatchObject({
      error: "this model does not support image input",
      errorType: "provider.invalid-request",
      errorStatus: 400,
    });
    expect(parseTurnOutput(UNREADABLE)).toMatchObject({
      error: "Image could not be decoded: broken.png",
      errorType: "unknown",
      errorStatus: null,
    });
    // A 403 with the same message.
    const auth = REFUSED.replace("provider.invalid-request", "provider.auth");
    expect(parseTurnOutput(auth).errorType).toBe("provider.auth");
    // The type goes with the last error, and may be missing.
    const untyped = JSON.stringify({ type: "error", error: { message: "x" } });
    expect(parseTurnOutput(`${REFUSED}\n${untyped}`)).toMatchObject({
      errorType: null,
      errorStatus: null,
    });
    expect(parseTurnOutput(text("Hello")).errorType).toBeNull();
  });

  it("an_error_message_is_cut_to_500_characters", () => {
    const out = parseTurnOutput(
      JSON.stringify({ type: "error", error: { message: "e".repeat(900) } }),
    );
    expect(out.error).toHaveLength(500);
  });

  it("junk_lines_are_skipped", () => {
    const out = parseTurnOutput(fixtures.junk as string);
    expect(out).toEqual({
      reply: "A\n\nB",
      parts: [
        { type: "text", text: "A" },
        { type: "text", text: "B" },
      ],
      calls: [],
      error: null,
      errorType: null,
      errorStatus: null,
    });
  });

  it("parts_and_summaries_are_bounded", () => {
    const many = parseTurnOutput(fixtures.many as string);
    expect(many.parts).toHaveLength(200);
    expect(many.parts[0]).toMatchObject({ id: "call_100" });
    expect(many.parts[199]).toMatchObject({ id: "call_299" });

    const big = parseTurnOutput(fixtures.bigOutput as string).parts[0];
    expect(big).toMatchObject({ type: "tool", truncated: true });
    expect(big?.type === "tool" && big.output?.length).toBe(2000);

    const bigText = parseTurnOutput(fixtures.bigText as string);
    expect(bigText.parts[0]).toEqual({
      type: "text",
      text: "y".repeat(20_000),
    });
  });

  it("the_reply_is_cut_to_100000_characters", () => {
    const log = Array.from({ length: 6 }, () => text("z".repeat(20_000))).join(
      "\n",
    );
    expect(parseTurnOutput(log).reply).toHaveLength(100_000);
  });

  it("the_same_call_id_twice_keeps_the_later_line", () => {
    const out = parseTurnOutput(fixtures.repeated as string);
    expect(out.parts).toHaveLength(1);
    expect(out.parts[0]).toMatchObject({
      id: "call_1",
      status: "completed",
      output: "done",
    });
    expect(out.calls).toEqual([
      { id: "call_1", tool: "agent_set_brief", input: { brief: "b" } },
    ]);
  });

  it("postgres_unstorable_characters_are_dropped_or_replaced", () => {
    const bad = "a\u0000b\ud800c";
    const log = [
      text(bad),
      JSON.stringify({
        type: "tool_use",
        part: {
          id: `call${bad}`,
          tool: `t${bad}`,
          state: { status: "completed", title: bad, input: {}, output: bad },
        },
      }),
      JSON.stringify({ type: "error", error: { message: bad } }),
    ].join("\n");
    const out = parseTurnOutput(log);
    const good = "ab�c";
    expect(out.reply).toBe(good);
    expect(out.error).toBe(good);
    expect(out.parts[0]).toEqual({ type: "text", text: good });
    expect(out.parts[1]).toMatchObject({
      id: `call${good}`,
      name: `t${good}`,
      title: good,
      output: good,
    });
    expect(out.calls[0]).toMatchObject({ id: `call${good}`, tool: `t${good}` });
    // A cut through a surrogate pair leaves no lone half.
    const cut = parseTurnOutput(text(`${"x".repeat(19_999)}\u{1F600}`));
    expect(cut.parts[0]).toEqual({
      type: "text",
      text: `${"x".repeat(19_999)}\ufffd`,
    });
  });

  it("every_output_is_a_valid_turn", () => {
    for (const [name, log] of Object.entries(fixtures)) {
      const out = parseTurnOutput(log);
      const body = {
        turn: {
          id: "t",
          clientMessageId: "c",
          message: "m",
          status: "succeeded",
          reply: out.reply,
          parts: out.parts,
          error: out.error,
          createdAt: "2026-12-15T00:00:00.000Z",
          finishedAt: null,
        },
      };
      expect(accepts.personalAgentTurn(body), name).toBe(true);
    }
  });
});
