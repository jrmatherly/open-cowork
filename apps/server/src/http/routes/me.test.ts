import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MANAGED_OPENCODE_CONFIG_APPLIED_HEADER as APPLIED,
  accepts,
  MANAGED_OPENCODE_CONFIG_CAPABILITY_HEADER as CAPABLE,
  isSessionEnding,
  OPENWORK_CLOUD_MCP_NAME,
  MANAGED_OPENCODE_CONFIG_RESTORED_HEADER as RESTORED,
} from "@open-cowork/contract";
import {
  BRAND_ACCENTS,
  desktopManagedConfig,
  OCW_DESKTOP_MCP_ID,
  publish,
  saveDraft,
  withTx,
} from "@open-cowork/core";
import { testConfig } from "@open-cowork/core/testing";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";
import { createDesktopSession } from "../../desktop/sessions.js";
import type { OrgSkill, SkillCatalog } from "../../skills/catalog.js";
import {
  ADMIN,
  approveAs,
  lastAuditOf,
  PUBLIC,
  poll,
  seedUser,
  sessionRow,
  startBody,
  U1,
  U2,
} from "../../testing/identity.js";
import { forEachServerEngine, request } from "../../testing/kit.js";
import { runLogin } from "../../testing/mock-idp.js";
import { seedProviders } from "../../upstream/providers.js";
import { askInForce } from "../../workspace-tools/ask.js";
import { TESTED_DESKTOP_VERSION } from "./app-version.js";
import { GOOGLE_TOOLS_PROMPT } from "./me.js";

function logoFile(bytes: Buffer): string {
  const path = join(mkdtempSync(join(tmpdir(), "cowork-logo-")), "logo.png");
  writeFileSync(path, bytes);
  return path;
}

/** The JSON body, untyped: tests read every shape. */
// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response | Promise<Response>): Promise<any> =>
  (await r).json();

// What desktop-config sends every session.
const BASE = { connectEnabled: true, desktopAutomationsEnabled: false };

// What desktop-config sends a member's desktop session and never a workspace's.
const DESKTOP_ONLY = {
  browserUploadPermissions: {
    enabled: true,
    organizationId: "org_cowork",
    memberId: U1,
  },
  fileSendPermissions: {
    enabled: true,
    organizationId: "org_cowork",
    memberId: U1,
  },
  opencodeV2Only: true,
  allowCustomProviders: false,
  allowLocalModels: false,
  allowedDesktopVersions: [TESTED_DESKTOP_VERSION],
};

const skill = (name: string, description: string) =>
  ({ name, description }) as OrgSkill;
const catalog: SkillCatalog = {
  revision: "abc123",
  pluginName: "Org skills",
  skills: [
    skill("pdf-forms", "Fill PDF forms."),
    skill("tdd", "Write the test first."),
  ],
  agents: [],
  skippedAgents: [],
};

forEachServerEngine(
  "v1 me",
  ({ deps, db, app, idp, clock }) => {
    let token: string;
    let cookie: string;

    beforeEach(async () => {
      const signedIn = await runLogin(app, idp, { host: PUBLIC, sub: U1 });
      if (signedIn.cookie === null) throw new Error("U1 did not sign in");
      cookie = signedIn.cookie;
      token = (
        await createDesktopSession(deps, {
          userId: U1,
          orgId: deps.config.org.id,
          via: "handoff",
        })
      ).token;
    });
    afterEach(() => {
      deps.skills = undefined;
      deps.config.mcp = undefined;
    });
    // Org skills reach the desktop only through the cloud tools, so they need MCP on.
    const withSkills = (c = catalog) => {
      deps.skills = { current: () => c };
      deps.config.mcp = {
        introspection: { clientId: "vmcp", clientSecret: "s".repeat(32) },
        namespace: "mcp",
        policyName: "mcp-policy",
        vmcpName: "tools",
        internalPort: 8081,
      };
    };

    test.each([
      ["/api/runtime-config", "runtimeConfig", undefined],
      ["/v1/features", "features", undefined],
      ["/v1/me", "me", "bearer"],
      ["/v1/me/orgs", "orgs", "bearer"],
      ["/v1/me/desktop-config", "desktopConfig", "bearer"],
    ] as const)("%s is accepted by the client", async (path, name, auth) => {
      const r = await request(app, "GET", path, {
        host: PUBLIC,
        bearer: auth && token,
      });
      expect(r.status).toBe(200);
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(accepts[name](await r.json())).toBe(true);
    });

    test("runtime-config needs no auth, does not redirect, and is same-origin with publicUrl", async () => {
      const r = await request(app, "GET", "/api/runtime-config", {
        host: PUBLIC,
      });
      expect(r.status).toBe(200);
      expect(r.headers.get("location")).toBeNull();
      const body = (await r.json()) as { denApiUrl: string };
      expect(new URL(body.denApiUrl).origin).toBe(
        new URL(testConfig.publicUrl).origin,
      );
    });

    // Client apps/desktop/electron/desktop-bootstrap-ipc.mjs:62: the bare-origin form its activation accepts.
    test("runtime_config_passes_the_activation_check", async () => {
      const r = await request(app, "GET", "/api/runtime-config", {
        host: PUBLIC,
      });
      expect((await json(r)).denApiUrl).toMatch(/^https:\/\/[^/?#]+\/?$/);
    });

    test("features answers exactly the device-login flag", async () => {
      const r = await request(app, "GET", "/v1/features", { host: PUBLIC });
      expect(await r.json()).toEqual({
        features: { remoteDesktopDeviceLogin: true },
      });
    });

    test("me and orgs carry the user, org and role", async () => {
      const me = await request(app, "GET", "/v1/me", {
        host: PUBLIC,
        bearer: token,
      });
      expect(await me.json()).toEqual({
        user: { id: U1, email: "a@x.test", name: "A" },
        session: { activeOrganizationId: "org_cowork" },
      });
      const orgs = await request(app, "GET", "/v1/me/orgs", {
        host: PUBLIC,
        bearer: token,
      });
      expect(await orgs.json()).toEqual({
        orgs: [
          { id: "org_cowork", name: "CoWork", slug: "cowork", role: "member" },
        ],
        activeOrgId: "org_cowork",
        activeOrgSlug: "cowork",
      });
    });

    test("orgs activeOrgId equals me activeOrganizationId", async () => {
      const me = await json(
        request(app, "GET", "/v1/me", { host: PUBLIC, bearer: token }),
      );
      const orgs = await json(
        request(app, "GET", "/v1/me/orgs", { host: PUBLIC, bearer: token }),
      );
      expect(orgs.activeOrgId).toBe(me.session.activeOrganizationId);
      expect(orgs.activeOrgSlug).toBe("cowork");
    });

    test("device token passes meForDevice", async () => {
      const s = await startBody(app);
      await approveAs(app, idp, U1, s.user_code);
      clock.advance(5_000);
      const { access_token } = (await poll(app, s)).body;
      const me = await (
        await request(app, "GET", "/v1/me", {
          bearer: access_token,
          host: PUBLIC,
        })
      ).json();
      const orgs = await (
        await request(app, "GET", "/v1/me/orgs", {
          bearer: access_token,
          host: PUBLIC,
        })
      ).json();
      expect(accepts.meForDevice(me, orgs)).toBe(true);
    });

    test("active-organization by id and by slug; unknown -> 404; empty -> 400", async () => {
      const post = (body: object) =>
        request(app, "POST", "/v1/me/active-organization", {
          host: PUBLIC,
          bearer: token,
          body,
        });
      expect(
        await (await post({ organizationId: "org_cowork" })).json(),
      ).toEqual({
        activeOrganizationId: "org_cowork",
        activeOrgSlug: "cowork",
      });
      expect((await sessionRow(db, token)).org_id).toBe("org_cowork");
      expect((await post({ organizationSlug: "cowork" })).status).toBe(200);
      const nf = await post({ organizationId: "nope" });
      expect(nf.status).toBe(404);
      expect(await nf.json()).toEqual({ error: "organization_not_found" });
      const bad = await post({});
      expect(bad.status).toBe(400);
      expect((await json(bad)).error).toBe("invalid_request");
    });

    test("active-organization records the org on a workspace session", async () => {
      const ws = (
        await createDesktopSession(deps, {
          userId: U1,
          orgId: deps.config.org.id,
          via: "workspace",
        })
      ).token;
      const { id } = await sessionRow(db, ws);
      await db.kysely
        .updateTable("app.sessions_desktop")
        .set({ org_id: null })
        .where("id", "=", id)
        .execute();
      const r = await request(app, "POST", "/v1/me/active-organization", {
        host: PUBLIC,
        bearer: ws,
        body: { organizationId: "org_cowork" },
        env: { wsOwner: U1 },
      });
      expect(r.status).toBe(200);
      expect((await sessionRow(db, ws)).org_id).toBe("org_cowork");
    });

    test("browser cookie works for /v1/me; a cookie write needs a same-site Origin", async () => {
      const me = await request(app, "GET", "/v1/me", { host: PUBLIC, cookie });
      expect((await json(me)).user.id).toBe(U1);
      const ok = await request(app, "POST", "/v1/me/active-organization", {
        host: PUBLIC,
        cookie,
        body: { organizationId: "org_cowork" },
      });
      expect(ok.status).toBe(200);
      const r = await request(app, "POST", "/v1/me/active-organization", {
        host: PUBLIC,
        cookie,
        body: { organizationId: "org_cowork" },
        headers: { origin: "https://evil.test" },
      });
      expect(r.status).toBe(403);
      expect((await json(r)).error).toBe("bad_origin");
    });

    test("desktop-config ignores the client's org and sandbox headers", async () => {
      const r = await request(app, "GET", "/v1/me/desktop-config", {
        host: PUBLIC,
        bearer: token,
        headers: {
          "x-openwork-org-id": "other",
          "X-OpenWork-Sandbox-Only": "1",
          "X-OpenWork-Sandbox-Modes": "a,b",
        },
      });
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({
        ...BASE,
        ...DESKTOP_ONLY,
      });
    });

    test("browser upload scope is the session's active org and user", async () => {
      const get = (path: string) =>
        json(request(app, "GET", path, { host: PUBLIC, bearer: token }));
      const body = await get("/v1/me/desktop-config");
      expect(body.browserUploadPermissions).toEqual({
        enabled: true,
        organizationId: (await get("/v1/me/orgs")).activeOrgId,
        memberId: (await get("/v1/me")).user.id,
      });
      expect(accepts.desktopConfigFields(body)).toBe(true);
    });

    test("a workspace session gets no upload permissions", async () => {
      const ws = await createDesktopSession(deps, {
        userId: U1,
        orgId: deps.config.org.id,
        via: "workspace",
      });
      const body = await json(
        request(app, "GET", "/v1/me/desktop-config", {
          host: PUBLIC,
          bearer: ws.token,
          env: { wsOwner: U1 },
        }),
      );
      expect(body).not.toHaveProperty("browserUploadPermissions");
      expect(body).not.toHaveProperty("fileSendPermissions");
    });

    // The client refuses every send with 403 when these ids are not its session's (managed-desktop-policy.ts:814-815).
    test("file_send_scope_matches_the_session_org", async () => {
      withSkills();
      const as = { host: PUBLIC, bearer: token };
      const get = (path: string) => json(request(app, "GET", path, as));
      const { fileSendPermissions } = await get("/v1/me/desktop-config");
      const me = await get("/v1/me");
      expect(fileSendPermissions).toEqual({
        enabled: true,
        organizationId: me.session.activeOrganizationId,
        memberId: me.user.id,
      });
      const minted = await json(
        request(app, "POST", "/v1/mcp/token", { ...as, body: {} }),
      );
      expect(fileSendPermissions.organizationId).toBe(minted.organizationId);
    });

    // Once a desktop has seen sends enabled, a body it cannot parse refuses every send with 503 (managed-desktop-policy.ts:803-807).
    test("desktop_config_passes_the_client_schema", async () => {
      const ws = await createDesktopSession(deps, {
        userId: U1,
        orgId: deps.config.org.id,
        via: "workspace",
      });
      const check = async () => {
        for (const body of [
          await desktopConfig(token),
          await desktopConfig(ws.token, U1),
        ]) {
          expect(accepts.desktopConfigStrict(body)).toBe(true);
          // No rule for a send, an upload or a private value: every send asks, with the remember options (D35).
          expect(body).not.toHaveProperty("agentPermissions");
        }
      };
      await check();
      await publishConfig({ model: "ocw-llms/claude-haiku-5-5" });
      expect(await desktopConfig(token)).toHaveProperty("defaultModel");
      await check();
      deps.config.desktop = {
        brandAccent: "teal",
        brandLogoFile: logoFile(Buffer.from("png")),
      };
      try {
        expect(await desktopConfig(token)).toHaveProperty("brandLogoUrl");
        await check();
      } finally {
        deps.config.desktop = undefined;
        await publishConfig({});
      }
    });

    test("desktop_config_turns_on_v2_only_for_desktops", async () => {
      const body = await json(
        request(app, "GET", "/v1/me/desktop-config", {
          host: PUBLIC,
          bearer: token,
        }),
      );
      expect(body.opencodeV2Only).toBe(true);
      expect(accepts.desktopConfigFields(body)).toBe(true);
    });

    test("workspace_sessions_get_no_v2_only", async () => {
      const ws = await createDesktopSession(deps, {
        userId: U1,
        orgId: deps.config.org.id,
        via: "workspace",
      });
      const body = await json(
        request(app, "GET", "/v1/me/desktop-config", {
          host: PUBLIC,
          bearer: ws.token,
          env: { wsOwner: U1 },
        }),
      );
      expect(body.connectEnabled).toBe(true);
      expect(body).not.toHaveProperty("opencodeV2Only");
    });

    test("desktopConfigFields refuses a non-boolean opencodeV2Only", () => {
      expect(accepts.desktopConfigFields({ opencodeV2Only: "yes" })).toBe(
        false,
      );
      expect(accepts.desktopConfigFields({ opencodeV2Only: true })).toBe(true);
    });

    const desktopConfig = (
      bearer: string,
      wsOwner?: string,
      headers?: Record<string, string>,
    ) =>
      json(
        request(app, "GET", "/v1/me/desktop-config", {
          host: PUBLIC,
          bearer,
          headers,
          ...(wsOwner && { env: { wsOwner } }),
        }),
      );
    /** Publishes `cfg` as U1 and returns its version. */
    const publishConfig = (cfg: object) =>
      withTx(db, async (t) => {
        const { version } = await saveDraft(t, deps.config.org.id, cfg, U1);
        await publish(t, deps.config.org.id, version, U1);
        return version;
      });
    beforeAll(() =>
      seedUser(db, U2, { groups: ["cowork_users", "cowork_admins"] }),
    );
    const adminToken = async (via: "handoff" | "workspace" = "handoff") =>
      (
        await createDesktopSession(deps, {
          userId: U2,
          orgId: deps.config.org.id,
          via,
        })
      ).token;

    test("a browser session gets the same desktop-only keys", async () => {
      const r = await request(app, "GET", "/v1/me/desktop-config", {
        host: PUBLIC,
        cookie,
      });
      expect(await json(r)).toEqual({ ...BASE, ...DESKTOP_ONLY });
    });

    test("desktop_config_restricts_members_to_org_models", async () => {
      const body = await desktopConfig(token);
      expect(body.allowCustomProviders).toBe(false);
      expect(body.allowLocalModels).toBe(false);
      expect(accepts.desktopConfigFields(body)).toBe(true);
    });

    test("desktop_config_lets_admins_add_providers", async () => {
      const body = await desktopConfig(await adminToken());
      expect(body.allowCustomProviders).toBe(true);
      expect(body.allowLocalModels).toBe(true);
      expect(accepts.desktopConfigFields(body)).toBe(true);
    });

    test("desktop_config_pins_allowed_versions_to_tested", async () => {
      for (const bearer of [token, await adminToken()])
        expect((await desktopConfig(bearer)).allowedDesktopVersions).toEqual([
          TESTED_DESKTOP_VERSION,
        ]);
    });

    test("workspace_sessions_get_no_model_access_or_version_keys", async () => {
      const ws = await createDesktopSession(deps, {
        userId: U1,
        orgId: deps.config.org.id,
        via: "workspace",
      });
      for (const body of [
        await desktopConfig(ws.token, U1),
        await desktopConfig(await adminToken("workspace"), U2),
      ]) {
        expect(body.connectEnabled).toBe(true);
        expect(body).not.toHaveProperty("allowCustomProviders");
        expect(body).not.toHaveProperty("allowLocalModels");
        expect(body).not.toHaveProperty("allowedDesktopVersions");
      }
    });

    test("desktop_config_never_sends_a_sandbox_rule", async () => {
      for (const bearer of [token, await adminToken()]) {
        const body = await desktopConfig(bearer);
        expect(body.connectEnabled).toBe(true);
        expect(body).not.toHaveProperty("agentPermissions");
        // Keep this check if agentPermissions is ever sent: no rule may carry these actions.
        const actions = (body.agentPermissions?.rules ?? []).map(
          (rule: { action: string }) => rule.action,
        );
        for (const action of [
          "sandbox_opt_out",
          "host_execution",
          "browser_upload",
          "file_send",
          "private_value_fill",
        ])
          expect(actions).not.toContain(action);
      }
    });

    test("desktopConfigFields refuses malformed model access and version keys", () => {
      for (const bad of [
        { allowCustomProviders: "no" },
        { allowLocalModels: "no" },
        { allowedDesktopVersions: "0.18.82" },
        { allowedDesktopVersions: [18] },
      ])
        expect(accepts.desktopConfigFields(bad), JSON.stringify(bad)).toBe(
          false,
        );
    });

    const managed = (over: Record<string, unknown> = {}) => ({
      name: "org-tool-rules",
      hash: "a".repeat(64),
      version: 1,
      source: "org",
      config: {
        permissions: [
          { action: "openwork-cloud_x_send", effect: "ask", resource: "*" },
          { action: "openwork-cloud_x_delete", effect: "deny", resource: "*" },
        ],
        policies: [
          {
            action: "tool.use",
            effect: "deny",
            resource: "openwork-cloud_x_drop:*",
          },
        ],
      },
      ...over,
    });
    const policy = {
      action: "tool.use",
      effect: "deny",
      resource: "openwork-cloud_x_a:*",
    };

    test("desktopConfigFields accepts a managed config whose rules pass the client's guard", () => {
      expect(
        accepts.desktopConfigFields({ managedOpencodeConfig: managed() }),
      ).toBe(true);
    });

    test("desktopConfigFields refuses a managed config with a bad hash, a version of 0 or a name over 64 characters", () => {
      for (const bad of [
        { hash: "A".repeat(64) },
        { version: 0 },
        { name: "n".repeat(65) },
      ])
        expect(
          accepts.desktopConfigFields({ managedOpencodeConfig: managed(bad) }),
          JSON.stringify(bad),
        ).toBe(false);
    });

    test("desktopConfigFields refuses a managed rule the client would drop", () => {
      for (const permissions of [
        [{ action: "openwork-cloud_x", effect: "prompt", resource: "*" }],
        [{ action: "openwork-cloud_x", effect: "ask" }],
        ["openwork-cloud_x"],
        { "openwork-cloud_x": "ask" },
        undefined,
      ])
        expect(
          accepts.desktopConfigFields({
            managedOpencodeConfig: managed({
              config: permissions === undefined ? {} : { permissions },
            }),
          }),
          JSON.stringify(permissions),
        ).toBe(false);
    });

    test("desktopConfigFields accepts a managed config with only policies", () => {
      expect(
        accepts.desktopConfigFields({
          managedOpencodeConfig: managed({
            config: { policies: [policy, { ...policy, effect: "allow" }] },
          }),
        }),
      ).toBe(true);
    });

    test("desktopConfigFields refuses a managed policy the engine would not read", () => {
      for (const policies of [
        [{ ...policy, action: "tool.call" }],
        [{ ...policy, effect: "ask" }],
        [{ ...policy, resource: 7 }],
        [{ action: "tool.use", effect: "deny" }],
        ["openwork-cloud_x_a:*"],
        { "openwork-cloud_x_a:*": "deny" },
      ])
        expect(
          accepts.desktopConfigFields({
            managedOpencodeConfig: managed({ config: { policies } }),
          }),
          JSON.stringify(policies),
        ).toBe(false);
    });

    const CAP = { [CAPABLE]: "1" };
    /** A fresh desktop session for U1. */
    const desktopToken = async () =>
      (
        await createDesktopSession(deps, {
          userId: U1,
          orgId: deps.config.org.id,
          via: "handoff",
        })
      ).token;
    /** The managed-config lines logged while `fn` runs. */
    const managedLines = async (fn: () => Promise<unknown>) => {
      const lines: string[] = [];
      const log = deps.log;
      deps.log = (l) => lines.push(l);
      try {
        await fn();
      } finally {
        deps.log = log;
      }
      return lines.filter((l) => l.startsWith("desktop-config: "));
    };
    const sentLine = (sent: string, applied: string) =>
      `desktop-config: user ${U1} managed config sent ${sent} applied ${applied}`;

    test("desktop_config_records_the_applied_hash_for_the_session", async () => {
      const cfg = {
        permission: { "tools_member-tools_workspace_shell": "ask" },
      };
      const hash =
        desktopManagedConfig(cfg, await publishConfig(cfg))?.hash ?? "";
      const sessionIds = async () =>
        (
          await db.kysely
            .selectFrom("app.sessions_desktop")
            .select("id")
            .execute()
        ).map((r) => r.id);
      /** A new desktop session for U1 and its row id. */
      const session = async () => {
        const before = new Set(await sessionIds());
        const token = await desktopToken();
        const id = (await sessionIds()).find((x) => !before.has(x)) ?? "";
        return { token, id };
      };
      const asCaller = async (subjectRef: string) =>
        askInForce(
          deps,
          { userId: U1, kind: "desktop", subjectRef, isAdmin: false },
          "workspace_shell",
        );
      const fresh = await session();
      await desktopConfig(fresh.token, undefined, { ...CAP, [APPLIED]: hash });
      expect(await asCaller(fresh.id)).toBe("ok");
      const malformed = await session();
      await desktopConfig(malformed.token, undefined, {
        ...CAP,
        [APPLIED]: "nothex",
      });
      expect(await asCaller(malformed.id)).toBe("not_applied");
      const incapable = await session();
      await desktopConfig(incapable.token, undefined, { [APPLIED]: hash });
      expect(await asCaller(incapable.id)).toBe("not_applied");
      // A browser workspace's session sends the headers too, but only a desktop's read records (T6).
      const before = new Set(await sessionIds());
      const viaWorkspace = (
        await createDesktopSession(deps, {
          userId: U1,
          orgId: deps.config.org.id,
          via: "workspace",
        })
      ).token;
      const wsId = (await sessionIds()).find((x) => !before.has(x)) ?? "";
      await desktopConfig(viaWorkspace, undefined, { ...CAP, [APPLIED]: hash });
      expect(await asCaller(wsId)).toBe("not_applied");
    });

    test("desktop_config_sends_managed_rules_to_a_capable_desktop", async () => {
      const cfg = { permission: { tools_github_create_issue: "ask" } };
      const version = await publishConfig(cfg);
      const body = await desktopConfig(token, undefined, CAP);
      expect(body.managedOpencodeConfig).toEqual(
        desktopManagedConfig(cfg, version),
      );
      expect(accepts.desktopConfigFields(body)).toBe(true);
      expect(accepts.desktopConfigStrict(body)).toBe(true);
      expect(Object.keys(body.managedOpencodeConfig.config)).toEqual([
        "permissions",
      ]);
      expect(body).not.toHaveProperty("agentPermissions");
    });

    test("desktop_config_sends_org_denies_as_policies", async () => {
      const cfg = {
        permission: { "tools_x_*": "ask", tools_x_delete: "deny" },
      };
      const version = await publishConfig(cfg);
      const body = await desktopConfig(token, undefined, CAP);
      expect(body.managedOpencodeConfig).toEqual(
        desktopManagedConfig(cfg, version),
      );
      expect(accepts.desktopConfigFields(body)).toBe(true);
      expect(accepts.desktopConfigStrict(body)).toBe(true);
      expect(Object.keys(body.managedOpencodeConfig.config)).toEqual([
        "permissions",
        "policies",
      ]);
      // M10: the desktop keeps OpenCode's cross-session tools.
      expect(JSON.stringify(body)).not.toContain("cross-session");
    });

    test("desktop_config_sends_no_managed_rules_without_the_capability_header", async () => {
      await publishConfig({ permission: { tools_github_create_issue: "ask" } });
      const today = await desktopConfig(token);
      expect(today).not.toHaveProperty("managedOpencodeConfig");
      expect(await desktopConfig(token, undefined, { [CAPABLE]: "0" })).toEqual(
        today,
      );
    });

    test("workspace_sessions_get_no_managed_rules", async () => {
      await publishConfig({ permission: { tools_github_create_issue: "ask" } });
      const ws = await createDesktopSession(deps, {
        userId: U1,
        orgId: deps.config.org.id,
        via: "workspace",
      });
      const body = await desktopConfig(ws.token, U1, CAP);
      expect(body.connectEnabled).toBe(true);
      expect(body).not.toHaveProperty("managedOpencodeConfig");
    });

    test("browser_sessions_get_no_managed_rules", async () => {
      await publishConfig({ permission: { tools_github_create_issue: "ask" } });
      let body: unknown;
      const lines = await managedLines(async () => {
        body = await json(
          request(app, "GET", "/v1/me/desktop-config", {
            host: PUBLIC,
            cookie,
            headers: { ...CAP, [APPLIED]: "a".repeat(64) },
          }),
        );
      });
      expect(body).toEqual({ ...BASE, ...DESKTOP_ONLY });
      expect(lines).toEqual([]);
    });

    test("desktop_config_sends_no_managed_rules_with_no_org_tool_entries", async () => {
      for (const cfg of [{}, { permission: { bash: "ask" } }]) {
        await publishConfig(cfg);
        expect(
          await desktopConfig(token, undefined, CAP),
          JSON.stringify(cfg),
        ).not.toHaveProperty("managedOpencodeConfig");
      }
      // An org with no published version.
      const org = deps.config.org;
      deps.config.org = { ...org, id: "org_never_published" };
      try {
        expect(await desktopConfig(token, undefined, CAP)).not.toHaveProperty(
          "managedOpencodeConfig",
        );
      } finally {
        deps.config.org = org;
      }
    });

    test("an_invalid_published_config_sends_no_managed_rules", async () => {
      // saveDraft doesn't validate, so this stores a row the validator would refuse.
      await publishConfig({
        permission: { tools_github_create_issue: "ask" },
        ocw_desktop: { onboardingPrompts: ["only one"] },
      });
      expect(await desktopConfig(token, undefined, CAP)).not.toHaveProperty(
        "managedOpencodeConfig",
      );
    });

    test("managed_rules_keep_the_database_order_and_hash_across_key_orders", async () => {
      await publishConfig({
        permission: { tools_x_delete: "deny", "tools_x_*": "ask" },
      });
      const a = (await desktopConfig(token, undefined, CAP))
        .managedOpencodeConfig;
      await publishConfig({
        permission: { "tools_x_*": "ask", tools_x_delete: "deny" },
      });
      const b = (await desktopConfig(token, undefined, CAP))
        .managedOpencodeConfig;
      expect(a.hash).toBe(b.hash);
      expect(a.config).toEqual({
        permissions: [
          { action: "openwork-cloud_x_*", effect: "ask", resource: "*" },
        ],
        policies: [
          {
            action: "tool.use",
            effect: "deny",
            resource: "openwork-cloud_x_delete:*",
          },
        ],
      });
      expect(b.config).toEqual(a.config);
    });

    test("the_desktop_server_name_is_the_clients", () => {
      expect(OCW_DESKTOP_MCP_ID).toBe(OPENWORK_CLOUD_MCP_NAME);
    });

    test("desktop_config_logs_the_applied_hash_once_per_change", async () => {
      await publishConfig({ permission: { tools_log_once: "ask" } });
      let hash = "";
      const lines = await managedLines(async () => {
        hash = (await desktopConfig(token, undefined, CAP))
          .managedOpencodeConfig.hash;
        await desktopConfig(token, undefined, CAP);
      });
      const h8 = hash.slice(0, 8);
      expect(lines).toEqual([sentLine(h8, "none")]);
      const applied = { ...CAP, [APPLIED]: hash };
      expect(
        await managedLines(async () => {
          await desktopConfig(token, undefined, applied);
          await desktopConfig(token, undefined, applied);
        }),
      ).toEqual([sentLine(h8, h8)]);
      await publishConfig({});
      expect(
        await managedLines(() => desktopConfig(token, undefined, applied)),
      ).toEqual([sentLine("none", h8)]);
    });

    test("two_desktops_of_one_member_do_not_repeat_the_line", async () => {
      const cfg = { permission: { tools_two_desktops: "deny" } };
      const version = await publishConfig(cfg);
      const hash = desktopManagedConfig(cfg, version)?.hash ?? "";
      const b = await desktopToken();
      const lines = await managedLines(async () => {
        for (let i = 0; i < 3; i++) {
          await desktopConfig(token, undefined, { ...CAP, [APPLIED]: hash });
          await desktopConfig(b, undefined, CAP);
        }
      });
      const h8 = hash.slice(0, 8);
      expect(lines).toEqual([sentLine(h8, h8), sentLine(h8, "none")]);
    });

    test("desktop_config_never_logs_a_raw_applied_header", async () => {
      const cfg = { permission: { tools_hostile_header: "ask" } };
      const version = await publishConfig(cfg);
      const hash = desktopManagedConfig(cfg, version)?.hash ?? "";
      const cases: [Record<string, string>, string][] = [
        [{ [APPLIED]: "a".repeat(10_000) }, "a".repeat(10_000)],
        [{ [APPLIED]: hash.toUpperCase() }, hash.toUpperCase()],
        [{ [APPLIED]: "a".repeat(65) }, "a".repeat(65)],
        [{ [APPLIED]: hash, [RESTORED]: "<script>" }, "<script>"],
      ];
      for (const [headers, raw] of cases) {
        const session = await desktopToken();
        const lines = await managedLines(() =>
          desktopConfig(session, undefined, { ...CAP, ...headers }),
        );
        expect(lines.length, raw.slice(0, 20)).toBeGreaterThan(0);
        expect(lines.some((l) => l.includes("invalid"))).toBe(true);
        for (const l of lines) {
          expect(l).toMatch(
            /^desktop-config: user \S+ (managed config sent \S+ applied \S+|restored its managed config \S+)$/,
          );
          expect(l.includes(raw)).toBe(false);
        }
      }
    });

    test("desktop_config_logs_nothing_about_managed_rules_for_a_request_without_the_header", async () => {
      const cfg = { permission: { tools_no_header: "ask" } };
      const version = await publishConfig(cfg);
      const hash = desktopManagedConfig(cfg, version)?.hash ?? "";
      expect(
        await managedLines(() =>
          desktopConfig(token, undefined, { [APPLIED]: hash }),
        ),
      ).toEqual([]);
    });

    test("desktop-config turns automations on only when they are configured", async () => {
      const ws = await createDesktopSession(deps, {
        userId: U1,
        orgId: deps.config.org.id,
        via: "workspace",
      });
      const desktop = () =>
        json(
          request(app, "GET", "/v1/me/desktop-config", {
            host: PUBLIC,
            bearer: token,
          }),
        );
      const off = await desktop();
      // Only its presence matters to desktop-config.
      const prev = deps.automations;
      deps.automations = {} as NonNullable<typeof deps.automations>;
      try {
        const on = await desktop();
        const pod = await json(
          request(app, "GET", "/v1/me/desktop-config", {
            host: PUBLIC,
            bearer: ws.token,
            env: { wsOwner: U1 },
          }),
        );
        expect(on.automationsEnabled).toBe(true);
        expect(off).not.toHaveProperty("automationsEnabled");
        expect(pod).not.toHaveProperty("automationsEnabled");
        for (const body of [off, on, pod]) {
          expect(body.desktopAutomationsEnabled).toBe(false);
          expect(accepts.desktopConfigFields(body)).toBe(true);
        }
      } finally {
        deps.automations = prev;
      }
    });

    const withExchange = (exchangeClientSecret?: string) => {
      deps.config.mcp = {
        introspection: { clientId: "vmcp", clientSecret: "s".repeat(32) },
        namespace: "mcp",
        policyName: "mcp-policy",
        vmcpName: "tools",
        internalPort: 8081,
        ...(exchangeClientSecret !== undefined && { exchangeClientSecret }),
      };
    };
    const workspaceConfig = async () => {
      const ws = await createDesktopSession(deps, {
        userId: U1,
        orgId: deps.config.org.id,
        via: "workspace",
      });
      return json(
        request(app, "GET", "/v1/me/desktop-config", {
          host: PUBLIC,
          bearer: ws.token,
          env: { wsOwner: U1 },
        }),
      );
    };

    test("desktop_config_turns_on_the_dashboard_where_tools_can_publish", async () => {
      withExchange("x");
      const bodies = [
        await json(
          request(app, "GET", "/v1/me/desktop-config", {
            host: PUBLIC,
            bearer: token,
          }),
        ),
        await json(
          request(app, "GET", "/v1/me/desktop-config", {
            host: PUBLIC,
            cookie,
          }),
        ),
      ];
      for (const body of bodies) {
        expect(body.dashboardEnabled).toBe(true);
        expect(accepts.desktopConfigStrict(body)).toBe(true);
        expect(accepts.desktopConfigFields(body)).toBe(true);
      }
    });

    test("workspace_sessions_get_no_dashboard", async () => {
      withExchange("x");
      expect(await workspaceConfig()).not.toHaveProperty("dashboardEnabled");
    });

    test("no_exchange_secret_means_no_dashboard", async () => {
      withExchange();
      const body = await json(
        request(app, "GET", "/v1/me/desktop-config", {
          host: PUBLIC,
          bearer: token,
        }),
      );
      expect(body).not.toHaveProperty("dashboardEnabled");
    });

    test("desktop-config carries the brand accent and logo url", async () => {
      deps.config.desktop = {
        brandAccent: "teal",
        brandLogoFile: logoFile(Buffer.from("png")),
      };
      try {
        const body = await json(
          request(app, "GET", "/v1/me/desktop-config", {
            host: PUBLIC,
            bearer: token,
          }),
        );
        expect(body).toEqual({
          ...BASE,
          brandAccentColor: "teal",
          brandLogoUrl: `${deps.config.publicUrl}/v1/brand/logo`,
          ...DESKTOP_ONLY,
        });
        expect(accepts.desktopConfigFields(body)).toBe(true);
        expect(body).not.toHaveProperty("brandAppName");
        expect(body).not.toHaveProperty("brandIconUrl");
      } finally {
        deps.config.desktop = undefined;
      }
    });

    test("desktop-config sends no logo url when the logo file cannot be served", async () => {
      const lines: string[] = [];
      const log = deps.log;
      deps.log = (l) => lines.push(l);
      try {
        for (const brandLogoFile of [
          join(tmpdir(), "cowork-no-such-logo.png"),
          logoFile(Buffer.alloc(0)),
          logoFile(Buffer.alloc(256 * 1024 + 1)),
        ]) {
          deps.config.desktop = { brandAccent: "teal", brandLogoFile };
          const body = await json(
            request(app, "GET", "/v1/me/desktop-config", {
              host: PUBLIC,
              bearer: token,
            }),
          );
          expect(body, brandLogoFile).toEqual({
            ...BASE,
            brandAccentColor: "teal",
            ...DESKTOP_ONLY,
          });
        }
        const warns = lines.filter((l) => l.startsWith("warn: "));
        expect(warns).toHaveLength(3);
        expect(warns[0]).toMatch(/^warn: DESKTOP_BRAND_LOGO_FILE /);
      } finally {
        deps.log = log;
        deps.config.desktop = undefined;
      }
    });

    test("every accent the server takes is one the client takes", () => {
      expect(BRAND_ACCENTS.length).toBe(22);
      for (const brandAccentColor of BRAND_ACCENTS)
        expect(accepts.desktopConfigFields({ brandAccentColor })).toBe(true);
      expect(accepts.desktopConfigFields({ brandAccentColor: "mauve" })).toBe(
        false,
      );
      expect(accepts.desktopConfigFields({ brandLogoUrl: "logo.png" })).toBe(
        false,
      );
    });

    test("desktop-config serves the published org model as the desktop's default", async () => {
      const get = () =>
        json(
          request(app, "GET", "/v1/me/desktop-config", {
            host: PUBLIC,
            bearer: token,
          }),
        );
      await publishConfig({ model: "ocw-llms/claude-haiku-5-5" });
      expect(await get()).toEqual({
        ...BASE,
        defaultModel: {
          providerID: "lpr_ocw_llms",
          modelID: "claude-haiku-5-5",
          source: "organization",
        },
        ...DESKTOP_ONLY,
      });
      await publishConfig({ model: "ocw-llms/" });
      expect(await get()).toEqual({
        ...BASE,
        ...DESKTOP_ONLY,
      });
      await publishConfig({});
      expect(await get()).toEqual({
        ...BASE,
        ...DESKTOP_ONLY,
      });
    });

    test("desktop-config carries the published onboarding prompts", async () => {
      const onboarding = {
        onboardingPrompts: ["Summarise my inbox", "Draft a status update"],
        onboardingPromptDescriptions: ["Email", "Weekly"],
      };
      await withTx(db, async (t) => {
        const { version } = await saveDraft(
          t,
          deps.config.org.id,
          { ocw_desktop: onboarding },
          U1,
        );
        await publish(t, deps.config.org.id, version, U1);
      });
      const ws = await createDesktopSession(deps, {
        userId: U1,
        orgId: deps.config.org.id,
        via: "workspace",
      });
      const bodies = [
        await json(
          request(app, "GET", "/v1/me/desktop-config", {
            host: PUBLIC,
            bearer: token,
          }),
        ),
        await json(
          request(app, "GET", "/v1/me/desktop-config", {
            host: PUBLIC,
            bearer: ws.token,
            env: { wsOwner: U1 },
          }),
        ),
      ];
      expect(bodies[0]).toEqual({
        ...BASE,
        ...onboarding,
        ...DESKTOP_ONLY,
      });
      expect(bodies[1]).toEqual({
        ...BASE,
        ...onboarding,
      });
      for (const body of bodies)
        expect(accepts.desktopConfigFields(body)).toBe(true);
    });

    test("desktop-config drops onboarding prompts that fail the client's schema", async () => {
      // saveDraft doesn't validate, so this stores a row the validator would refuse.
      await withTx(db, async (t) => {
        const { version } = await saveDraft(
          t,
          deps.config.org.id,
          {
            model: "ocw-llms/claude-haiku-5-5",
            ocw_desktop: { onboardingPrompts: ["only one"] },
          },
          U1,
        );
        await publish(t, deps.config.org.id, version, U1);
      });
      // getValidPublished withholds the whole invalid config, so defaultModel goes too.
      expect(
        await json(
          request(app, "GET", "/v1/me/desktop-config", {
            host: PUBLIC,
            bearer: token,
          }),
        ),
      ).toEqual({
        ...BASE,
        ...DESKTOP_ONLY,
      });
    });

    test("prompts are empty with no published prompt", async () => {
      const r = await request(app, "GET", "/v1/me/prompts", {
        host: PUBLIC,
        bearer: token,
      });
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ prompts: [] });
    });

    test("prompts carry the published org prompt", async () => {
      await withTx(db, async (t) => {
        const { version } = await saveDraft(
          t,
          deps.config.org.id,
          { ocw_desktop: { prompt: "Answer in plain English." } },
          U1,
        );
        await publish(t, deps.config.org.id, version, U1);
      });
      const body = await json(
        request(app, "GET", "/v1/me/prompts", { host: PUBLIC, bearer: token }),
      );
      expect(body).toEqual({
        prompts: [
          {
            id: "org-prompt",
            source: "organization",
            content: "Answer in plain English.",
          },
        ],
      });
      expect(accepts.memberPrompts(body)).toBe(true);
    });

    test("a published config that fails validation sends no prompt", async () => {
      await withTx(db, async (t) => {
        const { version } = await saveDraft(
          t,
          deps.config.org.id,
          { ocw_desktop: { prompt: "x" }, plugin: ["evil"] },
          U1,
        );
        await publish(t, deps.config.org.id, version, U1);
      });
      expect(
        await json(
          request(app, "GET", "/v1/me/prompts", {
            host: PUBLIC,
            bearer: token,
          }),
        ),
      ).toEqual({ prompts: [] });
    });

    test("prompts need a session", async () => {
      const r = await request(app, "GET", "/v1/me/prompts", { host: PUBLIC });
      expect(r.status).toBe(401);
    });

    describe("google steering prompt", () => {
      const GOOGLE_PROMPT = {
        id: "org-google-tools",
        source: "organization",
        content: GOOGLE_TOOLS_PROMPT,
      };
      const google = async (o: { enabled: boolean; granted: boolean }) => {
        await db.kysely.deleteFrom("app.upstream_providers").execute();
        await seedProviders(db, deps.config);
        await db.kysely
          .updateTable("app.upstream_providers")
          .set({ enabled: o.enabled })
          .where("id", "=", "google")
          .execute();
        if (o.granted)
          await db.kysely
            .insertInto("app.mcp_grants")
            .values({
              subject_type: "group",
              subject: "cowork_users",
              backend: "google-drive",
              effect: "permit",
              actions: ["call"],
              created_by: "admin",
            })
            .execute();
      };
      const prompts = () =>
        json(
          request(app, "GET", "/v1/me/prompts", {
            host: PUBLIC,
            bearer: token,
          }),
        );
      afterEach(async () => {
        await db.kysely.deleteFrom("app.mcp_grants").execute();
        await db.kysely
          .updateTable("app.upstream_providers")
          .set({ enabled: false })
          .execute();
      });

      test("google_prompt_for_a_member_with_google", async () => {
        withSkills();
        await google({ enabled: true, granted: true });
        const body = await prompts();
        expect(body).toEqual({ prompts: [GOOGLE_PROMPT] });
        expect(accepts.memberPrompts(body)).toBe(true);
      });

      test("google_prompt_needs_an_enabled_grant", async () => {
        withSkills();
        await google({ enabled: false, granted: true });
        expect(await prompts()).toEqual({ prompts: [] });
        await db.kysely.deleteFrom("app.mcp_grants").execute();
        await google({ enabled: true, granted: false });
        expect(await prompts()).toEqual({ prompts: [] });
      });

      test("google_prompt_needs_mcp", async () => {
        await google({ enabled: true, granted: true });
        expect(await prompts()).toEqual({ prompts: [] });
      });

      test("org_prompt_order_is_stable", async () => {
        withSkills();
        await google({ enabled: true, granted: true });
        await withTx(db, async (t) => {
          const { version } = await saveDraft(
            t,
            deps.config.org.id,
            { ocw_desktop: { prompt: "Answer in plain English." } },
            U1,
          );
          await publish(t, deps.config.org.id, version, U1);
        });
        expect(await prompts()).toEqual({
          prompts: [
            {
              id: "org-prompt",
              source: "organization",
              content: "Answer in plain English.",
            },
            GOOGLE_PROMPT,
          ],
        });
      });
    });

    test("desktop-config names the pod provider for a workspace session", async () => {
      await withTx(db, async (t) => {
        const { version } = await saveDraft(
          t,
          deps.config.org.id,
          { model: "ocw-llms/claude-haiku-5-5" },
          U1,
        );
        await publish(t, deps.config.org.id, version, U1);
      });
      const ws = await createDesktopSession(deps, {
        userId: U1,
        orgId: "org_cowork",
        via: "workspace",
      });
      const r = await request(app, "GET", "/v1/me/desktop-config", {
        host: PUBLIC,
        bearer: ws.token,
        env: { wsOwner: U1 },
      });
      expect(await r.json()).toEqual({
        ...BASE,
        defaultModel: {
          providerID: "ocw-llms",
          modelID: "claude-haiku-5-5",
          source: "organization",
        },
      });
    });

    test("bearer sign-out revokes; next /v1/me is session_revoked; admin host is 404", async () => {
      expect(
        (
          await request(app, "POST", "/api/auth/sign-out", {
            host: ADMIN,
            bearer: token,
            body: {},
          })
        ).status,
      ).toBe(404);
      const r = await request(app, "POST", "/api/auth/sign-out", {
        host: PUBLIC,
        bearer: token,
        body: {},
      });
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ success: true });
      expect(await lastAuditOf(db, "desktop.session.ended")).toMatchObject({
        actorSub: U1,
        actorKind: "user",
        result: "ok",
      });
      const me = await request(app, "GET", "/v1/me", {
        host: PUBLIC,
        bearer: token,
      });
      expect(me.status).toBe(401);
      const body = await json(me);
      expect(body.error).toBe("session_revoked");
      expect(isSessionEnding(401, body)).toBe(true);
    });

    test("cookie sign-out still reaches Better Auth", async () => {
      const r = await request(app, "POST", "/api/auth/sign-out", {
        host: PUBLIC,
        cookie,
        body: {},
      });
      expect(r.status).toBe(200);
      const me = await request(app, "GET", "/v1/me", { host: PUBLIC, cookie });
      expect(me.status).toBe(401);
    });

    test("unimplemented client routes are 404 not_found, not 401", async () => {
      for (const p of ["/v1/me/activation", "/v1/resources"]) {
        const r = await request(app, "GET", p, { host: PUBLIC, bearer: token });
        expect(r.status).toBe(404);
        expect(await r.json()).toEqual({ error: "not_found" });
      }
    });

    test("marketplaces is an empty list, so the desktop onboarding page loads", async () => {
      const r = await request(
        app,
        "GET",
        "/v1/marketplaces?status=active&limit=100",
        {
          host: PUBLIC,
          bearer: token,
        },
      );
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ items: [] });
      const anon = await request(app, "GET", "/v1/marketplaces", {
        host: PUBLIC,
      });
      expect(anon.status).toBe(401);
    });

    const reads = [
      ["/v1/inference-providers?scope=usable", accepts.gatewayProviders],
      [
        "/v1/resources/marketplace-capabilities",
        accepts.marketplaceCapabilities,
      ],
      ["/v1/me/library", accepts.meLibrary],
      [
        "/v1/inference-providers/device-share-options?providerIds=anthropic",
        accepts.deviceShareOptions,
      ],
      ["/v1/remote-devices", accepts.remoteDevices],
    ] as const;

    test.each(reads)(
      "the desktop accepts %s, and it needs a session",
      async (path, accepted) => {
        const r = await request(app, "GET", path, {
          host: PUBLIC,
          bearer: token,
        });
        expect(r.status).toBe(200);
        expect(accepted(await r.json())).toBe(true);
        const anon = await request(app, "GET", path, { host: PUBLIC });
        expect(anon.status).toBe(401);
      },
    );

    const get = (path: string, bearer: string = token) =>
      request(app, "GET", path, { host: PUBLIC, bearer });

    test("library lists the org skills plugin when skills are loaded", async () => {
      withSkills();
      const body = await json(get("/v1/me/library"));
      expect(body).toEqual({
        items: [
          {
            type: "plugin",
            id: "org-skills",
            name: "Org skills",
            description: "Skills your organization published.",
            componentKinds: ["skill"],
            componentCount: 2,
            role: "viewer",
            edges: [],
          },
        ],
      });
      expect(accepts.meLibrary(body)).toBe(true);
    });

    test("library stays empty with no skills", async () => {
      expect(await json(get("/v1/me/library"))).toEqual({ items: [] });
      withSkills({ ...catalog, skills: [] });
      expect(await json(get("/v1/me/library"))).toEqual({ items: [] });
    });

    test("library and resolved-plugins list no org skills with MCP off", async () => {
      withSkills();
      deps.config.mcp = undefined;
      expect(await json(get("/v1/me/library"))).toEqual({ items: [] });
      const body = await json(get("/v1/resolved-plugins?pluginIds=org-skills"));
      expect(body).toEqual({
        plugins: { "org-skills": { items: [] } },
        failures: {},
      });
    });

    test("library stays empty for a workspace session", async () => {
      withSkills();
      const ws = await createDesktopSession(deps, {
        userId: U1,
        orgId: "org_cowork",
        via: "workspace",
      });
      const r = await request(app, "GET", "/v1/me/library", {
        host: PUBLIC,
        bearer: ws.token,
        env: { wsOwner: U1 },
      });
      expect(await r.json()).toEqual({ items: [] });
    });

    test("resolved-plugins returns one skill object per skill", async () => {
      withSkills();
      const r = await get("/v1/resolved-plugins?pluginIds=org-skills");
      expect(r.status).toBe(200);
      const body = await json(r);
      expect(body.failures).toEqual({});
      const plugin = body.plugins["org-skills"];
      expect(Object.keys(plugin)).toEqual(["items"]);
      expect(plugin.items).toHaveLength(2);
      expect(plugin.items[0]).toEqual({
        id: "org-skills:pdf-forms",
        pluginId: "org-skills",
        configObjectId: "pdf-forms",
        configObject: {
          id: "pdf-forms",
          objectType: "skill",
          title: "pdf-forms",
          description: "Fill PDF forms.",
          currentFileName: "SKILL.md",
          currentFileExtension: "md",
          currentRelativePath: "skills/pdf-forms/SKILL.md",
          status: "active",
          updatedAt: null,
          latestVersion: { id: "abc123" },
        },
      });
      expect(accepts.resolvedPluginSkills(plugin)).toBe(true);
    });

    test("resolved-plugins answers an unknown plugin with no items", async () => {
      withSkills();
      // Any failures[id] makes the client throw and lose every plugin (den.ts:3219-3224), and a 404
      // sends it to a per-plugin path we don't serve (den.ts:4815-4823), so a stale id is an empty success.
      const body = await json(
        get("/v1/resolved-plugins?pluginIds=org-skills,nope"),
      );
      expect(body.plugins.nope).toEqual({ items: [] });
      expect(body.failures).toEqual({});
      expect(body.plugins["org-skills"].items).toHaveLength(2);
    });

    test("resolved-plugins refuses more than 100 ids", async () => {
      const ids = Array.from({ length: 101 }, (_, i) => `p${i}`).join(",");
      const r = await get(`/v1/resolved-plugins?pluginIds=${ids}`);
      expect(r.status).toBe(400);
      expect((await json(r)).error).toBe("invalid_request");
    });

    test("resolved-plugins needs a session", async () => {
      const r = await request(
        app,
        "GET",
        "/v1/resolved-plugins?pluginIds=org-skills",
        { host: PUBLIC },
      );
      expect(r.status).toBe(401);
    });

    test("device sharing is unavailable, so Open in Den stays hidden", async () => {
      const body = await json(
        request(app, "GET", "/v1/inference-providers/device-share-options", {
          host: PUBLIC,
          bearer: token,
        }),
      );
      expect(body.canShare).toBe(false);
    });

    // The desktop shows these messages; its device reporter also stops retrying only on 404 feature_disabled.
    test.each([
      [
        "POST",
        "/v1/plugins",
        "Connectors are managed in the admin portal. Organization skills come from a repository your administrator configures. Org plugins can't be created on this server.",
      ],
      [
        "PUT",
        "/v1/remote-devices/this-computer",
        "Remote devices aren't available on this server.",
      ],
      [
        "POST",
        "/v1/remote-devices",
        "Adding computers isn't available on this server.",
      ],
    ] as const)(
      "%s %s is refused as feature_disabled",
      async (method, path, message) => {
        const r = await request(app, method, path, {
          host: PUBLIC,
          bearer: token,
          body: {},
        });
        expect(r.status).toBe(404);
        const body = await json(r);
        expect(body.error).toBe("feature_disabled");
        expect(body.message).toBe(message);
        const anon = await request(app, method, path, {
          host: PUBLIC,
          body: {},
        });
        expect(anon.status).toBe(401);
      },
    );

    test("computers_answers_feature_disabled", async () => {
      const r = await request(app, "GET", "/v1/computers", {
        host: PUBLIC,
        bearer: token,
      });
      expect(r.status).toBe(404);
      expect(await json(r)).toEqual({
        error: "feature_disabled",
        message: "Computers aren't available on this server.",
      });
      const anon = await request(app, "GET", "/v1/computers", { host: PUBLIC });
      expect(anon.status).toBe(401);
    });
  },
  {
    idp: [{ sub: U1, email: "a@x.test", name: "A", groups: ["cowork_users"] }],
  },
);
