import { expect, test } from "vitest";
import { compilePolicy, type Grant } from "./compile.js";
import {
  type CedarPrincipal,
  callHints,
  evaluateTool,
  principalFromIntrospection,
} from "./evaluate.js";

const DRIVE = "google-drive";

const policy = (
  grants: (Partial<Grant> & { backend: string })[],
  backends: string[] = grants.map((g) => g.backend),
) =>
  compilePolicy(
    grants.map((g, i) => ({
      id: `g${i}`,
      subjectType: "group",
      subject: "eng",
      tool: null,
      effect: "permit",
      actions: ["call", "read"],
      conditions: {},
      ...g,
    })),
    backends,
  ).text;

const who = (o: Partial<CedarPrincipal> = {}): CedarPrincipal => ({
  sub: "u1",
  email: "u1@example.com",
  name: "",
  clientId: "openwork-desktop",
  scopes: ["mcp:read", "mcp:write"],
  groups: [],
  ...o,
});

const call = (text: string, p: CedarPrincipal, tool: string) =>
  evaluateTool(
    text,
    p,
    { backend: DRIVE, tool },
    "call_tool",
    callHints({}),
    "call",
  );

test("principal_from_introspection_maps_claims", () => {
  const claims = {
    active: true as const,
    sub: "u1",
    iss: "https://cowork.example.com",
    aud: "https://cowork.example.com/mcp/agent",
    exp: 2,
    iat: 1,
    name: null,
    client_id: "openwork-desktop",
    scope: "mcp:read mcp:write",
    groups: ["g"],
  };
  expect(principalFromIntrospection(claims).email).toBe("");
  expect(principalFromIntrospection({ ...claims, email: "a@x" })).toEqual({
    sub: "u1",
    email: "a@x",
    name: "",
    clientId: "openwork-desktop",
    scopes: ["mcp:read", "mcp:write"],
    groups: ["g"],
  });
});

test("user_grant_allows_only_that_user", () => {
  const text = policy([{ backend: DRIVE, subjectType: "user", subject: "u1" }]);
  expect(call(text, who(), "create_file").allowed).toBe(true);
  expect(call(text, who({ sub: "u2" }), "create_file")).toMatchObject({
    allowed: false,
    forbidden: false,
  });
});

test("group_grant_allows_members", () => {
  const text = policy([{ backend: DRIVE }]);
  expect(call(text, who({ groups: ["eng"] }), "create_file").allowed).toBe(
    true,
  );
  expect(call(text, who(), "create_file").allowed).toBe(false);
});

test("tool_forbid_beats_backend_permit", () => {
  const text = policy([
    { backend: DRIVE },
    { backend: DRIVE, tool: "download_file_content", effect: "forbid" },
  ]);
  const eng = who({ groups: ["eng"] });
  const denied = call(text, eng, "download_file_content");
  expect(denied).toMatchObject({ allowed: false, forbidden: true });
  expect(denied.reasons).toEqual(["grant-g1"]);
  expect(call(text, eng, "create_file").allowed).toBe(true);
});

test("default_deny_has_no_reasons", () => {
  expect(call(policy([]), who(), "create_file")).toEqual({
    allowed: false,
    forbidden: false,
    reasons: [],
  });
});

test("block_backend_scope_denies", () => {
  const blocked = who({
    groups: ["eng"],
    scopes: ["mcp:read", `block-backend:${DRIVE}`],
  });
  expect(
    call(policy([{ backend: DRIVE }], [DRIVE]), blocked, "create_file"),
  ).toMatchObject({ allowed: false, forbidden: true });
});

test("unparsable_policy_throws_and_never_allows", () => {
  expect(() => call("not cedar", who(), "create_file")).toThrow(
    expect.objectContaining({ status: 500, code: "internal_error" }),
  );
});
