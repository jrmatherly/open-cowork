// Copied from AI-OS-MultiUser apps/server/src/testing/mock-idp.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
// new code: the Vitest-free config entry, so the e2e server can load this file.
import { testConfig } from "@open-cowork/core/testing/config";
import type { Hono } from "hono";
import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from "jose";
import type { AppEnv } from "../deps.js";
// new code: request lives in http.js, which imports no Vitest.
import { request } from "./http.js";

// new code: Pocket ID's claims, with groups and an optional email.
export type MockUser = {
  sub: string;
  email: string | null;
  name: string;
  groups: string[];
  /** Leaves `groups` out of the ID token; userinfo still has it. */
  groupsOnlyInUserinfo?: boolean;
};

type Grant = {
  user: MockUser;
  redirectUri: string;
  codeChallenge: string;
  nonce: string | null;
};

export type MockIdp = {
  issuer: string;
  // new code: the users authorize picks from; a test may change them between logins.
  users: MockUser[];
  // new code: what each authorize request asked for, oldest first.
  authorizeRequests: Record<string, string>[];
  close(): Promise<void>;
};

const readBody = async (req: IncomingMessage) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  return new URLSearchParams(body);
};

const s256 = (verifier: string) =>
  createHash("sha256").update(verifier).digest("base64url");

const formDecode = (v: string) => new URLSearchParams(`v=${v}`).get("v");

/**
 * The client id and secret of a Basic header, decoded as RFC 6749 section
 * 2.3.1 says: base64, split at the first colon, then form-urlencoded.
 */
function basicCredentials(header: string) {
  const m = /^Basic ([A-Za-z0-9+/=]+)$/.exec(header);
  if (m?.[1] === undefined) return null;
  const pair = Buffer.from(m[1], "base64").toString("latin1");
  const colon = pair.indexOf(":");
  if (colon < 0) return null;
  return {
    clientId: formDecode(pair.slice(0, colon)),
    clientSecret: formDecode(pair.slice(colon + 1)),
  };
}

// new code: Pocket ID's claim set; email and email_verified only when the user has an email.
const userClaims = (user: MockUser, withGroups: boolean) => ({
  sub: user.sub,
  name: user.name,
  ...(withGroups && { groups: user.groups }),
  ...(user.email !== null && { email: user.email, email_verified: true }),
});

/**
 * An OpenID Connect provider for tests: discovery, JWKS, authorize, token and
 * userinfo, with PKCE (S256 only), single-use codes, `client_secret_basic`
 * and the nonce echoed when the client sends one. Authorize signs in the user
 * whose `sub` is the `login_hint`, or the first user without one.
 */
export async function startMockIdp(opts: {
  users: MockUser[];
}): Promise<MockIdp> {
  // new code: the client testConfig names, as the Pocket ID client is set up.
  const client = {
    clientId: testConfig.pocketId.clientId,
    clientSecret: testConfig.pocketId.clientSecret,
  };
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
  const grants = new Map<string, Grant>();
  const accessTokens = new Map<string, Grant>();
  const authorizeRequests: Record<string, string>[] = [];
  let issuer = "";

  const signIdToken = (claims: JWTPayload) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .sign(privateKey);

  const server = createServer(async (req, res) => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url ?? "/", issuer);
    try {
      switch (url.pathname) {
        case "/.well-known/openid-configuration":
          return json(200, {
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            jwks_uri: `${issuer}/jwks`,
            userinfo_endpoint: `${issuer}/userinfo`,
            response_types_supported: ["code"],
            subject_types_supported: ["public"],
            id_token_signing_alg_values_supported: ["RS256"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["client_secret_basic"],
          });
        case "/jwks":
          return json(200, { keys: [jwk] });
        case "/authorize": {
          const q = url.searchParams;
          authorizeRequests.push(Object.fromEntries(q));
          const challenge = q.get("code_challenge");
          const redirectUri = q.get("redirect_uri");
          // new code: login_hint picks the user.
          const hint = q.get("login_hint");
          const user =
            hint === null
              ? opts.users[0]
              : opts.users.find((u) => u.sub === hint);
          if (
            q.get("client_id") !== client.clientId ||
            q.get("response_type") !== "code" ||
            q.get("code_challenge_method") !== "S256" ||
            challenge === null ||
            redirectUri === null ||
            user === undefined
          ) {
            return json(400, { error: "invalid_request" });
          }
          const back = new URL(redirectUri);
          const code = randomBytes(16).toString("base64url");
          grants.set(code, {
            user,
            redirectUri,
            codeChallenge: challenge,
            nonce: q.get("nonce"),
          });
          back.searchParams.set("code", code);
          back.searchParams.set("state", q.get("state") ?? "");
          res.writeHead(302, { location: back.toString() });
          return res.end();
        }
        case "/token": {
          const form = await readBody(req);
          const basic = basicCredentials(req.headers.authorization ?? "");
          if (
            basic?.clientId !== client.clientId ||
            basic.clientSecret !== client.clientSecret
          ) {
            return json(401, { error: "invalid_client" });
          }
          const code = form.get("code") ?? "";
          const grant = grants.get(code);
          grants.delete(code);
          if (
            grant === undefined ||
            form.get("grant_type") !== "authorization_code" ||
            form.get("redirect_uri") !== grant.redirectUri ||
            s256(form.get("code_verifier") ?? "") !== grant.codeChallenge
          ) {
            return json(400, { error: "invalid_grant" });
          }
          const now = Math.floor(Date.now() / 1000);
          const idToken = await signIdToken({
            iss: issuer,
            aud: client.clientId,
            iat: now,
            exp: now + 300,
            ...userClaims(grant.user, !grant.user.groupsOnlyInUserinfo),
            ...(grant.nonce !== null && { nonce: grant.nonce }),
          });
          const accessToken = `access-${randomBytes(16).toString("base64url")}`;
          accessTokens.set(accessToken, grant);
          return json(200, {
            access_token: accessToken,
            refresh_token: `refresh-${randomBytes(16).toString("base64url")}`,
            id_token: idToken,
            token_type: "Bearer",
            expires_in: 300,
          });
        }
        case "/userinfo": {
          const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
          const grant = accessTokens.get(bearer?.[1] ?? "");
          if (grant === undefined) return json(401, { error: "invalid_token" });
          return json(200, userClaims(grant.user, true));
        }
      }
      return json(404, { error: "not_found" });
    } catch {
      return json(500, { error: "server_error" });
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    issuer,
    users: opts.users,
    authorizeRequests,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      ),
  };
}

const cookiesOf = (r: Response) =>
  r.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

// new code: sign-in's rate limit is per IP on real time, so each login gets its own address.
let lastIp = 0;

/**
 * Signs `sub` in on `host` through `app` and the mock: starts the sign-in
 * (`/api/auth/sign-in/social`, or a GET of `start`), lets the mock authorize,
 * and delivers its redirect to the callback with the state cookie.
 */
export async function runLogin(
  app: Hono<AppEnv>,
  idp: MockIdp,
  opts: { host: string; sub?: string; start?: string },
): Promise<{
  cookie: string | null;
  location: string;
  startSetCookie: string[];
  setCookie: string[];
  authorizeRequest: Record<string, string>;
}> {
  lastIp += 1;
  const n = lastIp;
  const headers = {
    [testConfig.clientIpHeader]: `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`,
  };
  const { host } = opts;
  let authorizeUrl: string | null;
  let started: Response;
  if (opts.start === undefined) {
    started = await request(app, "POST", "/api/auth/sign-in/social", {
      host,
      headers,
      body: {
        provider: "pocket-id",
        callbackURL: "/",
        // new code: as the /auth/sign-in route sends it, so callback errors land on /auth/error.
        errorCallbackURL: "/auth/error",
        loginHint: opts.sub,
        disableRedirect: true,
      },
    });
    authorizeUrl = started.ok
      ? ((await started.json()) as { url: string }).url
      : null;
  } else {
    started = await request(app, "GET", opts.start, { host, headers });
    authorizeUrl = started.headers.get("location");
  }
  if (authorizeUrl === null) {
    throw new Error(`runLogin: sign-in returned ${started.status}`);
  }
  const authorized = await fetch(authorizeUrl, { redirect: "manual" });
  const back = authorized.headers.get("location");
  if (authorized.status !== 302 || back === null) {
    throw new Error(`runLogin: authorize returned ${authorized.status}`);
  }
  const authorizeRequest = idp.authorizeRequests.at(-1) ?? {};
  const callback = new URL(back);
  const done = await request(app, "GET", callback.pathname + callback.search, {
    host: callback.host,
    cookie: cookiesOf(started),
    headers,
  });
  const setCookie = done.headers.getSetCookie();
  const session = setCookie.some((c) => /\.session_token=[^;]/.test(c));
  return {
    cookie: session ? cookiesOf(done) : null,
    location: done.headers.get("location") ?? "",
    startSetCookie: started.headers.getSetCookie(),
    setCookie,
    authorizeRequest,
  };
}
