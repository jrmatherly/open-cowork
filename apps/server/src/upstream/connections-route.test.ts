import {
  accepts,
  connectionNeedsReconnect,
  connectPollOutcome,
} from "@open-cowork/contract";
import { beforeEach, expect, test } from "vitest";
import {
  createDesktopSessionRow,
  seedUser,
  U1,
  U2,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { providerRow } from "../testing/upstream.js";
import {
  loadProvider,
  PROVIDER_CATALOGUE,
  seedProviders,
} from "./providers.js";
import { saveConnection } from "./store.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

forEachServerEngine("v1 mcp connections", ({ db, config, app }) => {
  let bearer: string;

  const enable = (...ids: string[]) =>
    db.kysely
      .updateTable("app.upstream_providers")
      .set({ enabled: true })
      .where("id", "in", ids)
      .execute();
  const grant = (backend: string, subject = "cowork_users") =>
    db.kysely
      .insertInto("app.mcp_grants")
      .values({
        subject_type: "group",
        subject,
        backend,
        effect: "permit",
        actions: ["call"],
        created_by: "admin",
      })
      .execute();
  const connect = (
    userId = U1,
    at = new Date(),
    requested: string[] | null = ["read", "write"],
  ) =>
    saveConnection(
      {
        db,
        keyring: config.keyring,
        providers: async () => providerRow("linear"),
        now: () => at,
        log: () => {},
      },
      userId,
      "linear",
      {
        accessToken: "a",
        accessExpiresAt: null,
        refreshToken: null,
        refreshExpiresAt: null,
        scopes: ["read"],
        account: { id: "acct", label: "Acme" },
      },
      requested,
    );
  const list = async () =>
    json(
      await request(app, "GET", "/v1/mcp-connections?scope=usable", { bearer }),
    );

  beforeEach(async () => {
    for (const t of [
      "app.upstream_connect_states",
      "app.upstream_connections",
      "app.mcp_grants",
      "app.sessions_desktop",
    ] as const) {
      await db.kysely.deleteFrom(t).execute();
    }
    await db.kysely.deleteFrom("app.users").execute();
    await db.kysely.deleteFrom("app.upstream_providers").execute();
    await seedProviders(db, config);
    await seedUser(db, U1);
    await seedUser(db, U2);
    bearer = await createDesktopSessionRow(db, U1);
    await enable("linear", "slack", "notion");
    await grant("linear");
    await grant("slack");
  });

  test("list_body_accepted_by_mit_parser", async () => {
    await connect();
    const body = await list();
    expect(accepts.mcpConnections(body)).toBe(true);
    const linear = body.connections.find(
      (c: { id: string }) => c.id === "linear",
    );
    expect(linear).toMatchObject({
      name: "Linear",
      authType: "oauth",
      credentialMode: "per_member",
      exposeDirectly: false,
      connected: true,
      connectedForMe: true,
      needsReconnect: false,
      credentialHealth: "ready",
      reconnectActionOwner: "member",
      grantedScopes: ["read"],
      externalAccountId: "acct",
    });
    expect(typeof linear.connectedAt).toBe("string");
  });

  test("list_hides_disabled_and_ungranted_providers", async () => {
    await grant("github");
    const ids = (await list()).connections
      .map((c: { id: string }) => c.id)
      .sort();
    // github: granted, not enabled; notion: enabled, not granted.
    expect(ids).toEqual(["linear", "slack"]);
  });

  test("needs_reconnect_maps_from_reconnect_required", async () => {
    await connect();
    await db.kysely
      .updateTable("app.upstream_connections")
      .set({ status: "reconnect_required" })
      .execute();
    const linear = (await list()).connections.find(
      (c: { id: string }) => c.id === "linear",
    );
    expect(linear).toMatchObject({
      needsReconnect: true,
      credentialHealth: "reconnect_required",
      connectedForMe: false,
    });
    expect(connectionNeedsReconnect(linear)).toBe(true);
  });

  const widen = () =>
    db.kysely
      .updateTable("app.upstream_providers")
      .set({ scopes_override: ["read", "write", "admin"] })
      .where("id", "=", "linear")
      .execute();
  const linearItem = async () =>
    (await list()).connections.find((c: { id: string }) => c.id === "linear");

  test("widened_scopes_since_connect_need_reconnect", async () => {
    await connect();
    await widen();
    const body = await list();
    expect(accepts.mcpConnections(body)).toBe(true);
    const linear = body.connections.find(
      (c: { id: string }) => c.id === "linear",
    );
    expect(linear).toMatchObject({
      needsReconnect: true,
      credentialHealth: "reconnect_required",
      connectedForMe: true,
    });
    expect(connectionNeedsReconnect(linear)).toBe(true);
    const start = await json(
      await request(app, "GET", "/v1/mcp-connections/linear/connect/start", {
        bearer,
      }),
    );
    expect(start.status).toBe("needs_auth");
    expect(start.authorizeUrl).toContain("/oauth/upstream/start?t=");
  });

  test("provider_granting_fewer_scopes_than_requested_is_not_stale", async () => {
    // Granted ["read"] of the requested ["read", "write"]; reconnecting would not change that.
    await connect();
    expect(await linearItem()).toMatchObject({
      needsReconnect: false,
      credentialHealth: "ready",
      grantedScopes: ["read"],
    });
  });

  test("connection_from_before_requested_scopes_is_not_stale", async () => {
    await connect(U1, new Date(), null);
    await widen();
    expect(await linearItem()).toMatchObject({
      needsReconnect: false,
      credentialHealth: "ready",
    });
  });

  test("reconnect_after_widening_clears_stale", async () => {
    await connect();
    await widen();
    expect((await linearItem()).needsReconnect).toBe(true);
    await connect(U1, new Date(), ["read", "write", "admin"]);
    expect(await linearItem()).toMatchObject({
      needsReconnect: false,
      credentialHealth: "ready",
    });
  });

  const DRIVE = "https://www.googleapis.com/auth/drive";
  /** A Google connection from before the catalogue asked for full Drive. */
  const googleBeforeFullDrive = async () => {
    await enable("google");
    await grant("google-drive");
    const old = PROVIDER_CATALOGUE.google.scopes.filter((s) => s !== DRIVE);
    await saveConnection(
      {
        db,
        keyring: config.keyring,
        providers: async () => providerRow("google"),
        log: () => {},
      },
      U1,
      "google",
      {
        accessToken: "a",
        accessExpiresAt: null,
        refreshToken: null,
        refreshExpiresAt: null,
        scopes: old,
        account: { id: "acct", label: "Acme" },
      },
      old,
    );
    return old;
  };
  const googleItem = async () =>
    (await list()).connections.find((c: { id: string }) => c.id === "google");

  test("existing_google_connection_asks_to_reconnect", async () => {
    await googleBeforeFullDrive();
    expect(await googleItem()).toMatchObject({
      needsReconnect: true,
      connectedForMe: true,
    });
  });

  // An admin's override replaces the default, so the new scope never arrives there by itself.
  test("override_without_drive_shows_no_reconnect", async () => {
    const old = await googleBeforeFullDrive();
    await db.kysely
      .updateTable("app.upstream_providers")
      .set({ scopes_override: old })
      .where("id", "=", "google")
      .execute();
    expect(await googleItem()).toMatchObject({ needsReconnect: false });
    expect((await loadProvider(db, config, "google")).scopes).not.toContain(
      DRIVE,
    );
  });

  test("connect_start_needs_auth_returns_one_time_ticket_url", async () => {
    const res = await request(
      app,
      "GET",
      "/v1/mcp-connections/linear/connect/start",
      { bearer },
    );
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(accepts.mcpConnectStart(body)).toBe(true);
    expect(body.status).toBe("needs_auth");
    const url = new URL(body.authorizeUrl);
    expect(url.origin + url.pathname).toBe(
      `${config.publicUrl}/oauth/upstream/start`,
    );
    expect(url.searchParams.get("t")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const rows = await db.kysely
      .selectFrom("app.upstream_connect_states")
      .selectAll()
      .execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: U1,
      provider: "linear",
      ticket_used_at: null,
    });
    const state = rows[0];
    if (state === undefined) throw new Error("no state row");
    expect(state.expires_at.getTime() - state.created_at.getTime()).toBe(
      600_000,
    );
    expect(JSON.stringify(rows[0])).not.toContain(url.searchParams.get("t"));
  });

  test("connect_start_connected_returns_null_url", async () => {
    await connect();
    const body = await json(
      await request(app, "GET", "/v1/mcp-connections/linear/connect/start", {
        bearer,
      }),
    );
    expect(body).toEqual({ status: "connected", authorizeUrl: null });
  });

  test("poll_outcome_flips_to_connected_on_new_connectedAt", async () => {
    await connect(U1, new Date(Date.now() - 60_000));
    const before = (await list()).connections.find(
      (c: { id: string }) => c.id === "linear",
    );
    const startedAt = Date.now();
    await connect(U1, new Date());
    const after = (await list()).connections.find(
      (c: { id: string }) => c.id === "linear",
    );
    const options = (match: typeof after) => ({
      previousConnectedAt: before.connectedAt,
      reconnectPending: connectionNeedsReconnect(match),
    });
    expect(
      connectPollOutcome(
        before,
        { startedAt, previousCheckedAt: null },
        options(before),
      ),
    ).toEqual({ kind: "waiting" });
    expect(
      connectPollOutcome(
        after,
        { startedAt, previousCheckedAt: null },
        options(after),
      ),
    ).toEqual({ kind: "connected" });
  });

  test("connector_add_and_discover_say_where_to_go", async () => {
    for (const path of [
      "/v1/mcp-connections",
      "/v1/mcp-connections/discover",
    ]) {
      const res = await request(app, "POST", path, { bearer, body: {} });
      expect(res.status).toBe(404);
      expect(await json(res)).toEqual({
        error: "feature_disabled",
        message:
          "Connectors are managed by your administrator in the admin portal.",
      });
      expect((await request(app, "POST", path, { body: {} })).status).toBe(401);
    }
    expect((await list()).connections).toBeInstanceOf(Array);
  });

  test("my_credential_route_is_not_served", async () => {
    const res = await request(
      app,
      "PUT",
      "/v1/mcp-connections/linear/my-credential",
      { bearer, body: { apiKey: "x" } },
    );
    expect(res.status).toBe(404);
    expect(await json(res)).toEqual({ error: "not_found" });
  });

  test("disconnect_removes_and_list_shows_connectedForMe_false", async () => {
    await connect();
    for (const path of [
      "/v1/mcp-connections/linear/disconnect-my-account",
      "/v1/oauth-providers/linear/disconnect",
    ]) {
      const res = await request(app, "POST", path, { bearer });
      expect(res.status).toBe(200);
      expect(await json(res)).toEqual({ ok: true });
      const linear = (await list()).connections.find(
        (c: { id: string }) => c.id === "linear",
      );
      expect(linear.connectedForMe).toBe(false);
      await connect();
    }
  });

  test("presets_are_empty", async () => {
    expect(
      await json(
        await request(app, "GET", "/v1/mcp-connections/presets", { bearer }),
      ),
    ).toEqual({ presets: [] });
  });

  test("unknown_id_is_404_not_found", async () => {
    for (const path of [
      "/v1/mcp-connections/jira/connect/start",
      "/v1/mcp-connections/notion/connect/start",
    ]) {
      const res = await request(app, "GET", path, { bearer });
      expect(res.status).toBe(404);
      expect(await json(res)).toEqual({ error: "not_found" });
    }
    expect(
      (
        await request(
          app,
          "POST",
          "/v1/mcp-connections/jira/disconnect-my-account",
          { bearer },
        )
      ).status,
    ).toBe(404);
  });

  test("no_session_is_401", async () => {
    expect((await request(app, "GET", "/v1/mcp-connections")).status).toBe(401);
    expect(
      (await request(app, "GET", "/v1/mcp-connections/linear/connect/start"))
        .status,
    ).toBe(401);
  });
});
