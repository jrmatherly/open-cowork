import { expect, test } from "vitest";
import { HELPER_PROTOCOL_VERSIONS, helperRpc } from "./helper-rpc.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const rpc = (method: string, params?: unknown, id: number | null = 1): any =>
  helperRpc({
    jsonrpc: "2.0",
    ...(id !== null && { id }),
    method,
    ...(params !== undefined && { params }),
  });

const call = (name: string, args: unknown) =>
  rpc("tools/call", { name, arguments: args }).body.result;

const text = (result: { content: { type: string; text: string }[] }) =>
  result.content.map((c) => c.text).join("\n");

test("helper_initialize_echoes_supported_versions", () => {
  for (const v of HELPER_PROTOCOL_VERSIONS) {
    const r = rpc("initialize", {
      protocolVersion: v,
      capabilities: {},
      clientInfo: { name: "t", version: "1" },
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: v,
        capabilities: { tools: {} },
        serverInfo: { name: "openwork-helper", version: "1" },
      },
    });
  }
  expect(
    rpc("initialize", { protocolVersion: "1999-01-01" }).body.result
      .protocolVersion,
  ).toBe("2025-06-18");
});

test("helper_notification_is_202_empty", () => {
  expect(rpc("notifications/initialized", undefined, null)).toEqual({
    status: 202,
    body: null,
  });
  expect(rpc("notifications/cancelled", { requestId: 1 }, null)).toEqual({
    status: 202,
    body: null,
  });
});

test("helper_lists_two_read_only_tools", () => {
  const { tools } = rpc("tools/list").body.result;
  expect(tools.map((t: { name: string }) => t.name)).toEqual([
    "search_capabilities",
    "execute_capability",
  ]);
  expect(tools[0].inputSchema).toEqual({
    type: "object",
    properties: { query: { type: "string" }, intent: { type: "string" } },
  });
  expect(tools[1].inputSchema).toEqual({
    type: "object",
    properties: { name: { type: "string" }, arguments: { type: "object" } },
    required: ["name"],
  });
  for (const t of tools) expect(t.annotations).toEqual({ readOnlyHint: true });
});

test("search_capabilities_returns_fixed_text", () => {
  const a = call("search_capabilities", {});
  const b = call("search_capabilities", { query: "slack", intent: "post" });
  expect(a.isError).not.toBe(true);
  expect(text(a)).toBe(text(b));
  expect(text(a)).toMatch(/already listed/);
});

test("execute_capability_names_direct_tool_and_is_error", () => {
  const r = call("execute_capability", {
    name: "github:create_issue",
    arguments: {},
  });
  expect(r.isError).toBe(true);
  expect(text(r)).toContain("github_create_issue");
});

test("helper_accepts_string_arguments", () => {
  expect(
    text(
      call("execute_capability", { name: "a:b", arguments: '{"text":"hi"}' }),
    ),
  ).toContain("a_b");
  expect(
    text(call("execute_capability", { name: "a:b", arguments: "null" })),
  ).toContain("a_b");
  expect(text(call("execute_capability", '{"name":"a:b"}'))).toContain("a_b");
  const bad = call("execute_capability", "{");
  expect(bad.isError).toBe(true);
  expect(text(bad)).not.toContain("_b");
});

test("execute_capability_rejects_malformed_name", () => {
  for (const name of ["no-colon", "a:b:c", "", "a b:c"]) {
    const r = call("execute_capability", { name, arguments: {} });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/<backend>:<tool>/);
  }
});

test("helper_unknown_tool_and_method", () => {
  expect(
    rpc("tools/call", { name: "nope", arguments: {} }).body.error.code,
  ).toBe(-32602);
  expect(rpc("resources/read", { uri: "x" }).body.error.code).toBe(-32601);
  expect(helperRpc("not json-rpc")).toMatchObject({
    status: 400,
    body: { error: { code: -32600 } },
  });
  expect(helperRpc({ id: 1, method: "tools/list" }).status).toBe(400);
});
