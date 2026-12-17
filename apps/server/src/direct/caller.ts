import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { BEARER } from "../http/principal.js";
import {
  type IntrospectionActive,
  introspectionResponse,
} from "../mcp/introspect-route.js";
import { COPY } from "./copy.js";

export type DirectCaller = { userId: string; claims: IntrospectionActive };

/** The member behind a desktop MCP token, read as vMCP reads it; no other client may transfer files. */
export async function directCaller(
  deps: ServerDeps,
  authorization: string | undefined,
): Promise<DirectCaller> {
  const token = BEARER.exec(authorization ?? "")?.[1];
  const claims =
    token === undefined
      ? null
      : await introspectionResponse(
          deps.db,
          deps.config,
          token,
          new Date(deps.now()),
        );
  if (!claims?.active)
    throw new HttpError(401, "invalid_token", COPY.invalidToken);
  if (claims.client_id !== "openwork-desktop")
    throw new HttpError(403, "desktop_only", COPY.desktopOnly);
  return { userId: claims.sub, claims };
}
