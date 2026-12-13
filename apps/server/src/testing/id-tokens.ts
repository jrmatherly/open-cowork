import { exportJWK, generateKeyPair, SignJWT } from "jose";

/** A signing key, the JWKS fetch that serves it, and ID tokens signed with it, as Pocket ID mints them. */
export async function testIdTokens() {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
  return {
    /** Answers any `/.well-known/jwks.json`; everything else is 404. */
    fetch: (async (url: string | URL) =>
      String(url).endsWith("/.well-known/jwks.json")
        ? Response.json({ keys: [jwk] })
        : new Response("{}", { status: 404 })) as typeof fetch,
    sign: (c: {
      sub: string;
      aud: string;
      iss: string;
      now: number;
      exp?: number;
    }) =>
      new SignJWT({})
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setSubject(c.sub)
        .setAudience(c.aud)
        .setIssuer(c.iss)
        .setIssuedAt(Math.floor(c.now / 1000) - 60)
        .setExpirationTime(c.exp ?? Math.floor(c.now / 1000) + 3600)
        .sign(privateKey),
  };
}
