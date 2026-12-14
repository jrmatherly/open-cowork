import { type Db, sql } from "@open-cowork/core";
import { Hono } from "hono";
import {
  PROVIDER_CATALOGUE,
  type ProviderId,
  type ProviderRow,
} from "../upstream/providers.js";

export type Seen = {
  method: string;
  url: URL;
  headers: Headers;
  form: URLSearchParams;
  json: unknown;
};

/** A Hono app standing in for any authorization server, reached through `fetch`; it records every request. */
export function fakeAs(build: (app: Hono) => void) {
  const app = new Hono();
  const seen: Seen[] = [];
  build(app);
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const text =
      req.method === "GET" || req.method === "HEAD"
        ? ""
        : await req.clone().text();
    let json: unknown = null;
    try {
      json = text === "" ? null : JSON.parse(text);
    } catch {
      json = null;
    }
    seen.push({
      method: req.method,
      url: new URL(req.url),
      headers: req.headers,
      form: new URLSearchParams(text),
      json,
    });
    return app.fetch(req);
  }) as typeof globalThis.fetch;
  return { fetch, seen };
}

/** A provider row as `loadProvider` builds it, with a client. */
export function providerRow(
  id: ProviderId,
  over: Partial<ProviderRow> = {},
): ProviderRow {
  const c = PROVIDER_CATALOGUE[id];
  return {
    id,
    displayName: c.displayName,
    kind: c.kind,
    mcpResourceUrl: c.mcpResourceUrl,
    displayUrl: c.displayUrl,
    vmcpBackends: c.vmcpBackends,
    authorizeUrl: c.authorizeUrl ?? "https://as.example.test/authorize",
    tokenUrl: c.tokenUrl ?? "https://as.example.test/token",
    revokeUrl: c.revokeUrl,
    issuer: c.issuer?.replace("<tenant>", "t1") ?? null,
    scopes: c.scopes,
    extraAuthParams: c.extraAuthParams,
    tokenAuthMethod: c.tokenAuthMethod,
    pkce: c.pkce,
    refreshWindowDays: c.refreshWindowDays,
    refreshMaxDays: c.refreshMaxDays,
    enabled: true,
    allowAutomationsDefault: false,
    dcrRegisteredAt: null,
    redirectUri: `https://cowork.example.test/oauth/upstream/callback/${id}`,
    client: { id: `${id}-client`, secret: `${id}-secret` },
    ...over,
  };
}

/**
 * Waits (5 s cap) until `done()` or until a session is queued on the
 * connection advisory lock for `(p, userId)` (the key `lockConnection` in
 * `upstream/store.ts` takes): a race test's proof that the second caller
 * reached the lock before the first one is let go.
 */
export async function untilQueuedOrDone(
  db: Db,
  p: ProviderId,
  userId: string,
  done: () => boolean,
): Promise<void> {
  const queued = async () =>
    (
      await sql<{ n: number }>`select count(*)::int as n from pg_locks
        where locktype = 'advisory' and not granted
          and database = (select oid from pg_database where datname = current_database())
          and classid::int = hashtext(${p}) and objid::int = hashtext(${userId})`.execute(
        db.kysely,
      )
    ).rows[0]?.n === 1;
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && !done() && !(await queued()))
    await new Promise((r) => setTimeout(r, 10));
}

/** An unsigned JWT; the token endpoint is trusted over TLS, so only its claims are read. */
export function idToken(claims: Record<string, unknown>): string {
  const b64 = (v: unknown) =>
    Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${b64({ alg: "RS256", typ: "JWT" })}.${b64(claims)}.sig`;
}
