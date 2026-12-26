import { beforeEach, expect, test, vi } from "vitest";
import { z } from "zod";
import { HttpError } from "../http/errors.js";
import {
  canaryToken,
  mintCliToken,
  mintMcpToken,
  revokeMcpToken,
} from "../mcp/tokens.js";
import { seedModelKey, seedUser, U1, U2, U3 } from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps } from "../testing/kit.js";
import {
  MEMBER_TOOLS,
  type MemberTool,
  type MemberToolCaller,
  memberToolsRpc,
} from "./mcp.js";

const SIGN_IN = "Sign in again to use your organization's tools.";

forEachServerEngine("member-tools backend", ({ db, config }) => {
  const deps = () => makeTestDeps({ db, config });
  const runs = vi.fn(
    async (_c: MemberToolCaller, a: { note: string }) => `ran ${a.note}`,
  );
  const deskOnly: MemberTool<z.ZodObject<{ note: z.ZodString }>> = {
    name: "desk_only",
    description: "Desktop only.",
    input: z.object({ note: z.string() }),
    readOnly: false,
    clients: ["desktop"],
    run: (_d, c, a) => runs(c, a),
  };
  const anyKind: MemberTool<z.ZodObject<{ note: z.ZodString }>> = {
    ...deskOnly,
    name: "any_kind",
    description: "Any kind.",
    readOnly: true,
    clients: ["desktop", "cli", "workspace", "automation"],
  };
  const TOOLS: MemberTool[] = [deskOnly, anyKind];

  beforeEach(async () => {
    await db.kysely.deleteFrom("app.mcp_tokens").execute();
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    runs.mockClear();
  });

  const token = async (
    userId: string,
    kind: "desktop" | "workspace" | "automation" = "desktop",
    subjectRef: string | null = kind === "desktop"
      ? null
      : kind === "workspace"
        ? userId
        : "s",
  ) =>
    (
      await mintMcpToken(db, {
        userId,
        clientKind: kind,
        subjectRef,
        scopes: ["mcp:read", "mcp:write"],
      })
    ).token;

  let n = 0;
  const rpc = async (
    method: string,
    params: object,
    bearer?: string,
    tools: readonly MemberTool[] = TOOLS,
  ) =>
    memberToolsRpc(
      deps(),
      bearer,
      { jsonrpc: "2.0", id: ++n, method, params },
      tools,
    );
  const call = async (
    name: string,
    args: unknown,
    bearer?: string,
    tools: readonly MemberTool[] = TOOLS,
  ) => {
    const reply = await rpc(
      "tools/call",
      { name, arguments: args },
      bearer,
      tools,
    );
    expect(reply.status).toBe(200);
    // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
    const body = reply.body as any;
    expect(body.error).toBeUndefined();
    return body.result as {
      content: { type: string; text: string }[];
      isError?: boolean;
    };
  };
  const refused = async (name: string, args: unknown, bearer?: string) => {
    const r = await call(name, args, bearer);
    expect(r.isError).toBe(true);
    return r.content[0]?.text;
  };

  test("the_production_registry_lists_through_tools_list", async () => {
    const reply = await memberToolsRpc(deps(), undefined, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
    const tools = (reply.body as any).result.tools as {
      name: string;
      inputSchema: unknown;
      annotations: { readOnlyHint: unknown };
    }[];
    expect(tools.map((t) => t.name).sort()).toEqual([
      "delete_artifact",
      "notify",
      "publish_artifact",
      "read_artifact",
    ]);
    for (const t of tools) {
      expect(typeof t.inputSchema).toBe("object");
      expect(typeof t.annotations.readOnlyHint).toBe("boolean");
    }
    const hint = (name: string) =>
      tools.find((t) => t.name === name)?.annotations;
    expect(hint("notify")).toEqual({ readOnlyHint: false });
    expect(hint("read_artifact")).toEqual({ readOnlyHint: true });
    expect(hint("publish_artifact")).toEqual({ readOnlyHint: false });
    expect(hint("delete_artifact")).toEqual({ readOnlyHint: false });
  });

  test("production_tool_names_are_unique", () => {
    const names = MEMBER_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });

  test("every_production_tool_names_a_client_kind", () => {
    for (const t of MEMBER_TOOLS) expect(t.clients.length).toBeGreaterThan(0);
  });

  test("lists_every_tool_with_its_read_only_hint", async () => {
    // biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
    const body = (await rpc("tools/list", {})).body as any;
    const tools = body.result.tools as {
      name: string;
      inputSchema: Record<string, unknown>;
      annotations: { readOnlyHint: boolean };
    }[];
    expect(tools.map((t) => t.name)).toEqual(["desk_only", "any_kind"]);
    expect(tools[0]?.annotations).toEqual({ readOnlyHint: false });
    expect(tools[1]?.annotations).toEqual({ readOnlyHint: true });
    expect(tools[0]?.inputSchema).not.toHaveProperty("$schema");
    expect(tools[0]?.inputSchema.required).toEqual(["note"]);
  });

  test("runs_a_tool_for_an_allowed_kind_with_the_caller", async () => {
    const r = await call(
      "any_kind",
      { note: "hi" },
      await token(U1, "workspace"),
    );
    expect(r.isError).toBeUndefined();
    expect(r.content).toEqual([{ type: "text", text: "ran hi" }]);
    expect(runs).toHaveBeenCalledWith(
      { userId: U1, kind: "workspace", subjectRef: U1, isAdmin: false },
      { note: "hi" },
    );
  });

  test("the_caller_carries_admin_state", async () => {
    await seedUser(db, U2, { groups: ["cowork_users", "cowork_admins"] });
    await call("any_kind", { note: "a" }, await token(U2));
    await call("any_kind", { note: "m" }, await token(U1));
    expect(runs.mock.calls.map(([c]) => [c.userId, c.isAdmin])).toEqual([
      [U2, true],
      [U1, false],
    ]);
  });

  test("refuses_a_kind_the_tool_does_not_list", async () => {
    expect(
      await refused("desk_only", { note: "hi" }, await token(U1, "workspace")),
    ).toBe("This tool works only in the OpenWork desktop app.");
    expect(runs).not.toHaveBeenCalled();
    const several: MemberTool = {
      ...deskOnly,
      name: "several",
      clients: ["desktop", "cli", "workspace"],
    };
    const r = await call(
      "several",
      { note: "hi" },
      await token(U1, "automation"),
      [several],
    );
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toBe(
      "This tool works only in the OpenWork desktop app, the OpenCode CLI or your browser workspace.",
    );
    const auto: MemberTool = {
      ...deskOnly,
      name: "auto",
      clients: ["automation"],
    };
    expect(
      (await call("auto", { note: "hi" }, await token(U1), [auto])).content[0]
        ?.text,
    ).toBe("This tool works only in automations and personal agents.");
    expect(runs).not.toHaveBeenCalled();
  });

  test("never_runs_for_the_catalogue_token", async () => {
    const t = await token(U1, "automation", `catalogue:${U1}`);
    expect(await refused("any_kind", { note: "hi" }, t)).toBeTruthy();
    expect(runs).not.toHaveBeenCalled();
  });

  test("asks_to_sign_in_without_a_live_member_token", async () => {
    await seedModelKey(db, U1);
    await seedUser(db, U3, { groups: [] });
    const revoked = await mintMcpToken(db, {
      userId: U1,
      clientKind: "desktop",
      subjectRef: null,
      scopes: ["mcp:read"],
    });
    await revokeMcpToken(db, revoked.tokenId);
    const cli = (await mintCliToken(db, U1)).token;
    expect(
      (await call("any_kind", { note: "hi" }, cli)).isError,
    ).toBeUndefined();
    for (const bearer of [
      undefined,
      "ocw-probe",
      canaryToken(config.keyring, Date.now()),
      revoked.token,
      await token(U3),
    ])
      expect(await refused("any_kind", { note: "hi" }, bearer)).toBe(SIGN_IN);
    expect(runs).toHaveBeenCalledTimes(1);
  });

  test("bad_arguments_and_unknown_tools_answer_errors", async () => {
    const t = await token(U1);
    expect(await refused("any_kind", { note: 7 }, t)).toMatch(/note/);
    expect(await refused("any_kind", "{not json", t)).toMatch(/JSON/);
    expect(runs).not.toHaveBeenCalled();
    const unknown = await rpc("tools/call", { name: "nope", arguments: {} }, t);
    expect(unknown.status).toBe(200);
    expect(unknown.body).toMatchObject({
      error: { code: -32602, message: "Unknown tool" },
    });
  });

  test("a_tool_refusal_is_an_error_result", async () => {
    const t = await token(U1);
    const limited: MemberTool = {
      ...anyKind,
      name: "limited",
      run: async () => {
        throw new HttpError(429, "rate_limited", "Too many notes today.");
      },
    };
    const r = await call("limited", { note: "hi" }, t, [limited]);
    expect(r).toEqual({
      content: [{ type: "text", text: "Too many notes today." }],
      isError: true,
    });
    const boom: MemberTool = {
      ...anyKind,
      name: "boom",
      run: async () => {
        throw new Error("secret internals");
      },
    };
    await expect(
      rpc("tools/call", { name: "boom", arguments: { note: "hi" } }, t, [boom]),
    ).rejects.toThrow("secret internals");
  });
});
