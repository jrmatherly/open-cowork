import { randomBytes, randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { columnTypes, forEachEngine, insert } from "../testing/index.js";

forEachEngine("schema 0008 upstream oauth", ({ db }) => {
  const user = async () => {
    const id = `sub-${randomUUID()}`;
    await insert(db, "app.users", { id, email: `${id}@cowork.test` });
    return id;
  };
  const provider = async (id = `p-${randomUUID()}`) => {
    await insert(db, "app.upstream_providers", {
      id,
      display_name: "P",
      kind: "static",
      display_url: "https://mcp.example.test/mcp",
      vmcp_backends: ["p"],
      scopes: [],
      token_auth_method: "client_secret_post",
    });
    return id;
  };
  const connection = (
    u: string,
    p: string,
    extra: Record<string, unknown> = {},
  ) => ({
    user_id: u,
    provider: p,
    status: "connected",
    key_id: "k1",
    connected_at: new Date(),
    ...extra,
  });

  test("migration_adds_token_columns_and_provider_fk", async () => {
    const u = await user();
    const p = await provider();
    await insert(db, "app.upstream_connections", connection(u, p));
    await expect(
      insert(db, "app.upstream_connections", connection(await user(), "nope")),
    ).rejects.toThrow();
    const { key_id: _, ...noKey } = connection(await user(), p);
    await expect(
      insert(db, "app.upstream_connections", noKey),
    ).rejects.toThrow();
    await expect(
      insert(
        db,
        "app.upstream_connections",
        connection(await user(), p, { key_id: "kx" }),
      ),
    ).rejects.toThrow();
    await expect(
      insert(
        db,
        "app.upstream_connections",
        connection(await user(), p, { status: "pending" }),
      ),
    ).rejects.toThrow();
    await expect(
      insert(
        db,
        "app.upstream_connections",
        connection(await user(), p, { access_token_enc: randomBytes(40) }),
      ),
    ).rejects.toThrow();
    await expect(
      insert(
        db,
        "app.upstream_connections",
        connection(await user(), p, {
          access_token_enc: randomBytes(40),
          access_token_nonce: randomBytes(13),
        }),
      ),
    ).rejects.toThrow();
    await insert(
      db,
      "app.upstream_connections",
      connection(await user(), p, {
        access_token_enc: randomBytes(40),
        access_token_nonce: randomBytes(12),
      }),
    );
    expect(await columnTypes(db, "app", "upstream_connections")).toMatchObject({
      access_token_enc: "bytea",
      refresh_token_nonce: "bytea",
      granted_scopes: "ARRAY",
      allow_automations: "boolean",
      version: "integer",
      connected_at: "timestamp with time zone",
    });
  });

  test("provider_dcr_secret_columns_null_together", async () => {
    const id = `p-${randomUUID()}`;
    await expect(
      insert(db, "app.upstream_providers", {
        id,
        display_name: "P",
        kind: "mcp_dcr",
        display_url: "https://mcp.example.test/mcp",
        vmcp_backends: ["p"],
        scopes: [],
        token_auth_method: "client_secret_post",
        dcr_client_secret_enc: randomBytes(30),
        dcr_client_secret_nonce: randomBytes(12),
      }),
    ).rejects.toThrow();
    await expect(
      insert(db, "app.upstream_providers", {
        id,
        display_name: "P",
        kind: "other",
        display_url: "u",
        vmcp_backends: [],
        scopes: [],
        token_auth_method: "x",
      }),
    ).rejects.toThrow();
  });

  test("connect_state_ticket_is_unique", async () => {
    const u = await user();
    const p = await provider();
    const ticket = randomBytes(32);
    const state = (extra: Record<string, unknown> = {}) => ({
      id: randomUUID(),
      start_ticket_sha256: ticket,
      user_id: u,
      provider: p,
      redirect_uri: "https://cowork.example.test/oauth/upstream/callback/p",
      expires_at: new Date(Date.now() + 600_000),
      ...extra,
    });
    await insert(db, "app.upstream_connect_states", state());
    await expect(
      insert(db, "app.upstream_connect_states", state()),
    ).rejects.toThrow();
    await expect(
      insert(
        db,
        "app.upstream_connect_states",
        state({
          start_ticket_sha256: randomBytes(32),
          pkce_verifier_enc: randomBytes(40),
        }),
      ),
    ).rejects.toThrow();
  });
});
