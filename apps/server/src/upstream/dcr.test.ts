import { DecryptError, open } from "@open-cowork/core";
import { beforeEach, expect, test } from "vitest";
import { forEachServerEngine } from "../testing/kit.js";
import { fakeAs, providerRow } from "../testing/upstream.js";
import { discoverAndRegister, registerDcrClient } from "./dcr.js";
import { loadProvider, seedProviders } from "./providers.js";

/** Airtable's real shape: the PRM at the root, basic auth only, no revocation endpoint. */
const airtable = () =>
  fakeAs((app) => {
    app.get("/.well-known/oauth-protected-resource", (c) =>
      c.json({
        resource: "https://mcp.airtable.com",
        authorization_servers: ["https://airtable.example.test"],
      }),
    );
    app.get("/.well-known/oauth-authorization-server", (c) =>
      c.json({
        issuer: "https://airtable.example.test",
        authorization_endpoint: "https://airtable.example.test/authorize",
        token_endpoint: "https://airtable.example.test/token",
        registration_endpoint: "https://airtable.example.test/register",
        token_endpoint_auth_methods_supported: ["client_secret_basic", "none"],
      }),
    );
    app.post("/register", (c) =>
      c.json(
        {
          client_id: "dcr-client",
          client_secret: "dcr-secret",
          client_secret_expires_at: 0,
        },
        201,
      ),
    );
  });

forEachServerEngine("upstream dcr", ({ db, config }) => {
  beforeEach(async () => {
    await db.kysely.deleteFrom("app.upstream_providers").execute();
    await seedProviders(db, config);
  });

  /** Atlassian's real shape: the PRM on the MCP host names an AS on another host, with a path. */
  const atlassian = () =>
    fakeAs((app) => {
      app.get("/.well-known/oauth-protected-resource/v2/mcp", (c) =>
        c.json({
          resource: "https://mcp.atlassian.com/v2/mcp",
          authorization_servers: ["https://auth.atlassian.com/abc123"],
        }),
      );
      app.get("/.well-known/oauth-authorization-server/abc123", (c) =>
        c.json({
          issuer: "https://auth.atlassian.com/abc123",
          authorization_endpoint: "https://auth.atlassian.com/abc123/authorize",
          token_endpoint: "https://auth.atlassian.com/abc123/token",
          registration_endpoint: "https://auth.atlassian.com/abc123/register",
          revocation_endpoint: "https://auth.atlassian.com/abc123/revoke",
          token_endpoint_auth_methods_supported: [
            "client_secret_basic",
            "client_secret_post",
          ],
          authorization_response_iss_parameter_supported: true,
        }),
      );
      app.post("/abc123/register", (c) =>
        c.json(
          {
            client_id: "dcr-client",
            client_secret: "dcr-secret",
            client_id_issued_at: 1,
            client_secret_expires_at: 0,
          },
          201,
        ),
      );
    });

  test("dcr_follows_prm_authorization_server_not_resource_origin", async () => {
    const as = atlassian();
    const p = await registerDcrClient(
      db,
      config.keyring,
      await loadProvider(db, config, "atlassian"),
      as.fetch,
    );
    const urls = as.seen.map(
      (s) => `${s.method} ${s.url.host}${s.url.pathname}`,
    );
    expect(urls).toEqual([
      "GET mcp.atlassian.com/.well-known/oauth-protected-resource/v2/mcp",
      "GET auth.atlassian.com/.well-known/oauth-authorization-server/abc123",
      "POST auth.atlassian.com/abc123/register",
    ]);
    expect(as.seen[2]?.json).toMatchObject({
      client_name: "Open CoWork",
      redirect_uris: [`${config.publicUrl}/oauth/upstream/callback/atlassian`],
      grant_types: ["authorization_code", "refresh_token"],
      token_endpoint_auth_method: "client_secret_post",
    });
    expect(p).toMatchObject({
      issuer: "https://auth.atlassian.com/abc123",
      authorizeUrl: "https://auth.atlassian.com/abc123/authorize",
      tokenUrl: "https://auth.atlassian.com/abc123/token",
      client: { id: "dcr-client", secret: "dcr-secret" },
    });
  });

  test("dcr_registers_once_and_seals_secret", async () => {
    const as = atlassian();
    await registerDcrClient(
      db,
      config.keyring,
      await loadProvider(db, config, "atlassian"),
      as.fetch,
    );
    const row = await db.kysely
      .selectFrom("app.upstream_providers")
      .selectAll()
      .where("id", "=", "atlassian")
      .executeTakeFirstOrThrow();
    expect(row.dcr_client_id).toBe("dcr-client");
    expect(row.dcr_registered_at).not.toBeNull();
    expect(
      Buffer.from(row.dcr_client_secret_enc ?? []).includes(
        Buffer.from("dcr-secret"),
      ),
    ).toBe(false);
    const sealed = {
      ciphertext: Buffer.from(row.dcr_client_secret_enc ?? []),
      nonce: Buffer.from(row.dcr_client_secret_nonce ?? []),
      keyId: row.dcr_client_secret_key_id ?? "",
    };
    expect(
      (
        await open(
          config.keyring,
          sealed,
          Buffer.from("upstream-dcr:atlassian"),
        )
      ).toString(),
    ).toBe("dcr-secret");
    await expect(
      open(config.keyring, sealed, Buffer.from("upstream-dcr:notion")),
    ).rejects.toThrow(DecryptError);
    const again = await registerDcrClient(
      db,
      config.keyring,
      await loadProvider(db, config, "atlassian"),
      as.fetch,
    );
    expect(as.seen.filter((s) => s.method === "POST")).toHaveLength(1);
    expect(again.client).toEqual({ id: "dcr-client", secret: "dcr-secret" });
  });

  test("dcr_uses_metadata_revocation_endpoint", async () => {
    await registerDcrClient(
      db,
      config.keyring,
      await loadProvider(db, config, "atlassian"),
      atlassian().fetch,
    );
    expect((await loadProvider(db, config, "atlassian")).revokeUrl).toBe(
      "https://auth.atlassian.com/abc123/revoke",
    );
  });

  test("dcr_stores_every_field_the_registration_fills_in", async () => {
    await registerDcrClient(
      db,
      config.keyring,
      await loadProvider(db, config, "airtable"),
      airtable().fetch,
    );
    expect(await loadProvider(db, config, "airtable")).toMatchObject({
      authorizeUrl: "https://airtable.example.test/authorize",
      tokenUrl: "https://airtable.example.test/token",
      revokeUrl: null,
      issuer: "https://airtable.example.test",
      tokenAuthMethod: "client_secret_basic",
      client: { id: "dcr-client", secret: "dcr-secret" },
    });
  });

  test("static_provider_client_comes_from_config", async () => {
    const p = await loadProvider(
      db,
      {
        ...config,
        upstream: { github: { clientId: "gh", clientSecret: "s" } },
      },
      "github",
    );
    expect(p.client).toEqual({ id: "gh", secret: "s" });
    expect((await loadProvider(db, config, "slack")).client).toBeNull();
  });
});

test("discover_and_register_uses_the_rows_redirect_and_the_root_resource", async () => {
  const as = airtable();
  const redirect = "http://127.0.0.1:8765/oauth/upstream/callback/airtable";
  const r = await discoverAndRegister(
    providerRow("airtable", { redirectUri: redirect }),
    as.fetch,
  );
  expect(as.seen[2]?.json).toMatchObject({
    redirect_uris: [redirect],
    token_endpoint_auth_method: "client_secret_basic",
  });
  expect(r).toEqual({
    authorizeUrl: "https://airtable.example.test/authorize",
    tokenUrl: "https://airtable.example.test/token",
    revokeUrl: null,
    issuer: "https://airtable.example.test",
    tokenAuthMethod: "client_secret_basic",
    client: { id: "dcr-client", secret: "dcr-secret" },
  });
});
