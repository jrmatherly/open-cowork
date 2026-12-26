import { type Config, listAudit } from "@open-cowork/core";
import { beforeEach, expect, test } from "vitest";
import { compilePolicy, type Grant } from "../mcp/cedar/compile.js";
import { mintDesktopToken } from "../mcp/tokens.js";
import {
  seedDesktopSession,
  seedUser,
  U1,
  U2,
  U3,
} from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps } from "../testing/kit.js";
import { seedProviders } from "../upstream/providers.js";
import {
  disconnect,
  saveConnection,
  storeDepsOf,
  tokenForUse,
} from "../upstream/store.js";
import { directCaller } from "./caller.js";
import { COPY } from "./copy.js";
import {
  authorizeDirect,
  DIRECT_TOOLS,
  DRIVE_FULL_SCOPE,
  directAudit,
  directAuditHourly,
  googleAccess,
} from "./policy.js";

const HOUR = 3_600_000;
const DOWNLOAD = "google-drive_download_file_content";

const withMcp = (config: Config): Config => ({
  ...config,
  mcp: {
    introspection: { clientId: "vmcp-tools", clientSecret: "intro" },
    namespace: "mcp",
    policyName: "mcp-policy",
    vmcpName: "tools",
    internalPort: 8081,
  },
});

forEachServerEngine("direct policy", ({ db, config }) => {
  const logs: string[] = [];
  const depsAt = (ms = 0) =>
    makeTestDeps(
      { db, config: withMcp(config) },
      { log: (l) => logs.push(l), now: () => Date.now() + ms },
    );
  const connections = () => `${new URL(config.publicUrl).origin}/connections`;

  const callerFor = async (userId: string) => {
    const { token } = await mintDesktopToken(
      db,
      userId,
      await seedDesktopSession(db, userId),
      ["mcp:read"],
    );
    return directCaller(depsAt(), `Bearer ${token}`);
  };

  /** Publishes one Drive permit for everyone, plus `more`. */
  async function applied(...more: Partial<Grant>[]): Promise<void> {
    const grants = [{}, ...more].map(
      (g, i): Grant => ({
        id: `g${i}`,
        subjectType: "all",
        subject: null,
        backend: "google-drive",
        tool: null,
        effect: "permit",
        actions: ["call", "read"],
        conditions: {},
        ...g,
      }),
    );
    const compiled = compilePolicy(grants, ["google-drive"]);
    await db.kysely
      .insertInto("app.mcp_policy_versions")
      .values({
        cedar_text: compiled.text,
        sha256: Buffer.from(compiled.sha256, "hex"),
        status: "applied",
        created_by: "admin",
        applied_at: new Date(),
      })
      .execute();
  }

  const connect = (scopes = [DRIVE_FULL_SCOPE]) =>
    saveConnection(storeDepsOf(depsAt()), U1, "google", {
      accessToken: "google-access",
      accessExpiresAt: new Date(Date.now() + HOUR),
      refreshToken: null,
      refreshExpiresAt: null,
      scopes,
      account: { id: null, label: null },
    });

  // Audit rows can't be deleted, so each audit test reads its own user's.
  const rowsOf = async (userId: string, action: string) =>
    (await listAudit(db, { limit: 100, action })).filter(
      (r) => r.actorSub === userId,
    );

  beforeEach(async () => {
    for (const t of [
      "app.upstream_connections",
      "app.mcp_tokens",
      "app.mcp_policy_versions",
      "app.users",
      "app.upstream_providers",
    ] as const)
      await db.kysely.deleteFrom(t).execute();
    await seedProviders(db, config);
    await db.kysely
      .updateTable("app.upstream_providers")
      .set({ enabled: true })
      .where("id", "=", "google")
      .execute();
    await seedUser(db, U1);
    await seedUser(db, U2);
    logs.length = 0;
  });

  test("no_grant_is_403_and_audited_once_an_hour", async () => {
    const caller = await callerFor(U2);
    const ask = (ms = 0, use: "download" | "create" = "download") =>
      expect(authorizeDirect(depsAt(ms), caller, use)).rejects.toMatchObject({
        status: 403,
        code: "tool_not_permitted",
        message: COPY.notPermitted(DIRECT_TOOLS[use].what),
      });
    await ask();
    await ask();
    const rows = await rowsOf(U2, "direct.denied");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorKind: "user",
      after: { tool: DOWNLOAD },
      result: "denied",
    });
    expect(logs).toHaveLength(1);
    await ask(0, "create");
    expect(await rowsOf(U2, "direct.denied")).toHaveLength(2);
    await ask(HOUR + 60_000);
    expect(await rowsOf(U2, "direct.denied")).toHaveLength(3);
  });

  test("backend_permit_allows_download", async () => {
    await applied();
    await authorizeDirect(depsAt(), await callerFor(U1), "download");
  });

  test("backend_permit_does_not_cover_gmail", async () => {
    await applied();
    await expect(
      authorizeDirect(depsAt(), await callerFor(U1), "draft"),
    ).rejects.toMatchObject({ code: "tool_not_permitted" });
  });

  test("tool_forbid_refuses_download_not_create", async () => {
    await applied({ tool: "download_file_content", effect: "forbid" });
    const caller = await callerFor(U1);
    await expect(
      authorizeDirect(depsAt(), caller, "download"),
    ).rejects.toMatchObject({ status: 403, code: "tool_not_permitted" });
    await authorizeDirect(depsAt(), caller, "create");
  });

  test("the_callers_own_id_and_groups_decide", async () => {
    await seedUser(db, U3, { groups: ["cowork_users", "eng"] });
    await applied(
      { backend: "google-gmail", subjectType: "group", subject: "eng" },
      { subjectType: "user", subject: U2, effect: "forbid" },
    );
    const refused = { code: "tool_not_permitted" };
    const one = await callerFor(U3);
    const two = await callerFor(U2);
    await authorizeDirect(depsAt(), one, "draft");
    await authorizeDirect(depsAt(), one, "replace");
    await expect(authorizeDirect(depsAt(), two, "draft")).rejects.toMatchObject(
      refused,
    );
    await expect(
      authorizeDirect(depsAt(), two, "replace"),
    ).rejects.toMatchObject(refused);
  });

  test.each([
    ["download", "google-drive_download_file_content"],
    ["create", "google-drive_create_file"],
    ["replace", "google-drive_update_file"],
    ["draft", "google-gmail_create_draft"],
  ] as const)("%s_is_governed_by_%s", async (use, name) => {
    const [backend = "", tool = ""] = name.split(/_(.*)/s);
    await applied(
      { backend: "google-gmail" },
      { backend, tool, effect: "forbid" },
    );
    const caller = await callerFor(U1);
    for (const other of ["download", "create", "replace", "draft"] as const) {
      const asked = authorizeDirect(depsAt(), caller, other);
      if (other === use)
        await expect(asked).rejects.toMatchObject({ status: 403 });
      else await asked;
    }
  });

  const unavailable = {
    status: 409,
    code: "google_unavailable",
    message: COPY.googleUnavailable,
  };

  test("disabled_provider_is_409", async () => {
    await applied();
    await db.kysely
      .updateTable("app.upstream_providers")
      .set({ enabled: false })
      .where("id", "=", "google")
      .execute();
    await expect(
      authorizeDirect(depsAt(), await callerFor(U1), "download"),
    ).rejects.toMatchObject(unavailable);
  });

  test("no_mcp_config_is_409", async () => {
    await applied();
    const { mcp: _, ...off } = withMcp(config);
    await expect(
      authorizeDirect(
        makeTestDeps({ db, config: off }),
        await callerFor(U1),
        "download",
      ),
    ).rejects.toMatchObject(unavailable);
  });

  test("not_connected_is_409", async () => {
    await expect(
      googleAccess(depsAt(), await callerFor(U1), {}),
    ).rejects.toMatchObject({
      status: 409,
      code: "google_not_connected",
      message: COPY.notConnected(connections()),
    });
  });

  test("revoked_connection_is_409_reconnect", async () => {
    await connect();
    await disconnect(storeDepsOf(depsAt()), U1, "google", {
      sub: U2,
      via: "admin",
    });
    await expect(
      googleAccess(depsAt(), await callerFor(U1), {}),
    ).rejects.toMatchObject({
      status: 409,
      code: "google_reconnect_required",
      message: COPY.reconnect(connections()),
    });
  });

  test("replace_without_full_drive_is_409", async () => {
    await connect(["https://www.googleapis.com/auth/drive.file"]);
    const caller = await callerFor(U1);
    await expect(
      googleAccess(depsAt(), caller, { fullDrive: true }),
    ).rejects.toMatchObject({
      status: 409,
      code: "drive_scope_missing",
      message: COPY.scopeMissing(connections()),
    });
    expect(await googleAccess(depsAt(), caller, {})).toBe("google-access");
  });

  test("other_connection_id_is_409", async () => {
    await connect();
    await expect(
      googleAccess(depsAt(), await callerFor(U1), { connectionId: "other" }),
    ).rejects.toMatchObject({
      status: 409,
      code: "connection_unavailable",
      message: COPY.connection,
    });
  });

  test("google_outage_on_refresh_is_503", async () => {
    await saveConnection(storeDepsOf(depsAt()), U1, "google", {
      accessToken: "old",
      accessExpiresAt: new Date(Date.now() - HOUR),
      refreshToken: "refresh",
      refreshExpiresAt: null,
      scopes: [],
      account: { id: null, label: null },
    });
    const deps = {
      ...depsAt(),
      config: {
        ...withMcp(config),
        upstream: { google: { clientId: "g", clientSecret: "s" } },
      },
      fetch: (async () =>
        new Response("down", { status: 503 })) as typeof fetch,
    };
    expect(await tokenForUse(storeDepsOf(deps), U1, "google")).toEqual({
      ok: false,
      reason: "transient",
    });
    await expect(
      googleAccess(deps, await callerFor(U1), {}),
    ).rejects.toMatchObject({
      status: 503,
      code: "temporarily_unavailable",
      message: COPY.unavailable,
    });
  });

  test("connected_returns_the_access_token", async () => {
    await connect();
    expect(
      await googleAccess(depsAt(), await callerFor(U1), {
        connectionId: "google-workspace",
        fullDrive: true,
      }),
    ).toBe("google-access");
  });

  test("audit_writes_every_event_and_hourly_writes_one_per_target", async () => {
    const caller = await callerFor(U1);
    const event = (targetId: string) => ({
      action: "direct.test",
      targetType: "drive_file",
      targetId,
      after: { size: 3 },
    });
    await directAudit(depsAt(), caller, event("f1"));
    await directAudit(depsAt(), caller, event("f1"));
    expect(await rowsOf(U1, "direct.test")).toHaveLength(2);
    await directAuditHourly(depsAt(), caller, event("f1"), "ok");
    await directAuditHourly(depsAt(), caller, event("f2"), "ok");
    await directAuditHourly(depsAt(), caller, event("f2"), "ok");
    const rows = await rowsOf(U1, "direct.test");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      actorKind: "user",
      targetType: "drive_file",
      targetId: "f2",
      after: { size: 3 },
      result: "ok",
    });
    expect(logs).toHaveLength(3);
  });
});
