import { describe, expect, test } from "vitest";
import { validateOrgConfig } from "./validate.js";

const errorsOf = (json: unknown) => {
  const r = validateOrgConfig(json);
  return r.ok ? [] : r.errors;
};
const KEY = `ocw_k_${"a".repeat(43)}`;

describe("validateOrgConfig", () => {
  test("accepts a plain config with {env:TOKEN}", () => {
    expect(
      validateOrgConfig({
        $schema: "https://opencode.ai/config.json",
        provider: { "ocw-llms": { name: "Open CoWork", models: { m1: {} } } },
        mcp: { docs: { type: "remote", url: "https://x.test/mcp" } },
        instructions: ["key is {env:TOKEN}"],
      }),
    ).toEqual({ ok: true });
  });

  test("$ must be an object under 256 KiB", () => {
    const message = "config must be an object under 256 KiB";
    for (const bad of [null, [], "x", 1]) {
      expect(errorsOf(bad)).toEqual([{ path: "$", message }]);
    }
    expect(errorsOf({ big: "x".repeat(256 * 1024) })).toEqual([
      { path: "$", message },
    ]);
  });

  test("only {env:TOKEN} is allowed in any string", () => {
    expect(errorsOf({ a: { b: ["ok {env:TOKEN}", "{env:HOME}"] } })).toEqual([
      {
        path: "$.a.b[1]",
        message: "only {env:TOKEN} is substituted for org users",
      },
    ]);
  });

  test("{env: in any case or spacing is refused unless exactly {env:TOKEN}", () => {
    const message = "only {env:TOKEN} is substituted for org users";
    const bad = [
      "{ENV:HOME}",
      "{ env:HOME}",
      "{env :HOME}",
      "{env:TOKEN }",
      "{Env:TOKEN}",
    ];
    expect(errorsOf({ a: bad })).toEqual(
      bad.map((_, i) => ({ path: `$.a[${i}]`, message })),
    );
  });

  test("{env: in an object key is refused", () => {
    expect(
      errorsOf({
        mcp: { d: { headers: { "X-{env:AWS_SECRET_ACCESS_KEY}": "1" } } },
      }),
    ).toEqual([
      {
        path: "$.mcp.d.headers.X-{env:AWS_SECRET_ACCESS_KEY}",
        message: "only {env:TOKEN} is substituted for org users",
      },
    ]);
  });

  test("no {file: in any string", () => {
    expect(errorsOf({ instructions: ["{file:~/.ssh/id_rsa}"] })).toEqual([
      {
        path: "$.instructions[0]",
        message: "{file:…} reads the user's disk; not allowed in org config",
      },
    ]);
  });

  test("{file: in any case or spacing, or in a key, is refused", () => {
    const message = "{file:…} reads the user's disk; not allowed in org config";
    expect(
      errorsOf({ a: ["{FILE:x}", "{ file :x}"], "{file:~/.ssh/id_rsa}": 1 }),
    ).toEqual([
      { path: "$.a[0]", message },
      { path: "$.a[1]", message },
      { path: "$.{file:~/.ssh/id_rsa}", message },
    ]);
  });

  test("no secret-looking string", () => {
    const message = "looks like a secret; use {env:TOKEN}";
    expect(
      errorsOf({
        a: `Bearer ${KEY}`,
        b: `sk-${"A1".repeat(10)}`,
        c: "sk-short",
      }),
    ).toEqual([
      { path: "$.a", message },
      { path: "$.b", message },
    ]);
  });

  test("secrets with dashes or underscores, and in keys, are refused; words ending in sk- are not", () => {
    const message = "looks like a secret; use {env:TOKEN}";
    const ant = `sk-ant-api03-${"a_b-".repeat(6)}`;
    expect(
      errorsOf({
        a: ant,
        b: `sk-proj-${"Ab1_".repeat(6)}`,
        c: "task-abcdefghijklmnopqrstuvwx",
        [KEY]: 1,
      }),
    ).toEqual([
      { path: "$.a", message },
      { path: "$.b", message },
      { path: `$.${KEY}`, message },
    ]);
  });

  test("a NUL character in a string or key is refused", () => {
    const message = "contains a NUL character";
    expect(errorsOf({ a: "x\u0000y", "k\u0000": 1 })).toEqual([
      { path: "$.a", message },
      { path: "$.k\u0000", message },
    ]);
  });

  test("nesting past 64 levels is refused, not thrown", () => {
    let deep: unknown = "x";
    for (let i = 0; i < 100_000; i++) deep = [deep];
    expect(errorsOf({ deep })).toEqual([
      { path: "$", message: "config is nested too deeply" },
    ]);
    let ok: unknown = "x";
    for (let i = 0; i < 63; i++) ok = { a: ok };
    expect(errorsOf(ok)).toEqual([]);
  });

  test("mcp and provider, when present, must be objects", () => {
    const message = "must be an object";
    expect(errorsOf({ mcp: [{ tools: {} }], provider: "ocw-llms" })).toEqual([
      { path: "$.mcp", message },
      { path: "$.provider", message },
    ]);
  });

  test("$.mcp.*.headers.* must not carry {env:TOKEN}", () => {
    expect(
      errorsOf({
        mcp: {
          docs: { headers: { Authorization: "Bearer {env:TOKEN}" } },
          other: { url: "https://x.test/{env:TOKEN}" },
        },
      }),
    ).toEqual([
      {
        path: "$.mcp.docs.headers.Authorization",
        message: "TOKEN is the model key, not an MCP token",
      },
    ]);
  });

  test("$.mcp.tools must be absent", () => {
    expect(errorsOf({ mcp: { tools: { type: "remote" } } })).toEqual([
      {
        path: "$.mcp.tools",
        message: "mcp.tools is added per user by the server",
      },
    ]);
  });

  test("ocw-llms baseURL, apiKey and npm must be absent", () => {
    const message =
      "set per surface by the server (the CLI and workspaces reach /llm/v1 on different ports)";
    expect(
      errorsOf({
        provider: {
          "ocw-llms": {
            npm: "@ai-sdk/openai-compatible",
            options: {
              baseURL: "https://x.test/llm/v1",
              apiKey: "{env:TOKEN}",
            },
          },
          other: { npm: "x", options: { baseURL: "https://y.test" } },
        },
      }),
    ).toEqual([
      { path: "$.provider.ocw-llms.options.baseURL", message },
      { path: "$.provider.ocw-llms.options.apiKey", message },
      { path: "$.provider.ocw-llms.npm", message },
    ]);
  });

  test("$.$schema, if present, is opencode's", () => {
    expect(errorsOf({ $schema: "https://evil.test/config.json" })).toEqual([
      { path: "$.$schema", message: "unexpected $schema" },
    ]);
  });
});
