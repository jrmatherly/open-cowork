import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import type { ServerDeps } from "../deps.js";

/**
 * Checks Envoy's `ws-id-token` cookie the way the workspace's SecurityPolicy
 * does (same JWKS, issuer and audience), so a request that reached port 8080
 * without Envoy cannot pass for the owner by its Host alone.
 */
export function workspaceIdTokens(
  deps: Pick<ServerDeps, "config" | "fetch" | "now">,
): (token: string | undefined, ownerId: string) => Promise<boolean> {
  const { issuer } = deps.config.pocketId;
  const audience = deps.config.workspaces?.oidcClientId;
  const jwks = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`), {
    ...(deps.fetch !== undefined && { [customFetch]: deps.fetch }),
  });
  return async (token, ownerId) => {
    if (token === undefined || audience === undefined) return false;
    try {
      const { payload } = await jwtVerify(token, jwks, {
        issuer,
        audience,
        // Envoy's jwt_authn allows 60 s of skew; without the same, a token it still accepts gets our 401.
        clockTolerance: 60,
        currentDate: new Date(deps.now()),
      });
      return payload.sub === ownerId;
    } catch {
      return false;
    }
  };
}
