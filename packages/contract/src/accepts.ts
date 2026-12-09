import {
  parseProviderConnection,
  parseProviderList,
} from "./openwork-client/cloud-provider-sync.js";
import { getDenOrgLlmProviders } from "./openwork-client/den-llm-providers.js";
import {
  DEN_SESSION_TERMINATION_CODES,
  DenApiError,
  deploymentFeatures,
  errorCode,
  getOrgList,
  getToken,
  getUser,
  isDenSessionRevokedError,
  isRecord,
  parseDenMcpToken,
  readRuntimeConfigDenApiUrl,
} from "./openwork-client/den-parsers.js";
import {
  deviceCodeChecks,
  deviceLoginEnabled,
  deviceTokenApproved,
  enrollChecks,
} from "./openwork-client/device-login.js";
import {
  getDenExternalMcpConnections,
  getDenMcpConnectionConnectStart,
} from "./openwork-client/mcp-connections.js";

// The client's checks throw where it rejects a body; here that means "not accepted".
function passes(check: () => unknown): boolean {
  try {
    check();
    return true;
  } catch {
    return false;
  }
}

/** Would the stock OpenWork desktop client accept this response body? One function per endpoint. */
export const accepts = {
  runtimeConfig: (body: unknown) => readRuntimeConfigDenApiUrl(body) !== null,
  features: (body: unknown) =>
    deploymentFeatures(body).remoteDesktopDeviceLogin === true &&
    passes(() => {
      if (!deviceLoginEnabled(body)) throw new Error("device login off");
    }),
  exchange: (body: unknown) =>
    getUser(body) !== null && getToken(body) !== null,
  me: (body: unknown) => getUser(body) !== null,
  orgs: (body: unknown) =>
    getOrgList(body).length > 0 &&
    isRecord(body) &&
    typeof body.activeOrgId === "string",
  meForDevice: (me: unknown, orgs: unknown) =>
    passes(() => enrollChecks(me, orgs)),
  deviceCode: (body: unknown) =>
    passes(() => deviceCodeChecks({ response: { ok: true } }, body)),
  deviceToken: (body: unknown) =>
    deviceTokenApproved({ response: { ok: true } }, body),
  mcpToken: (body: unknown) => parseDenMcpToken(body) !== null,
  // The client drops an item it cannot parse; a dropped item counts as refused.
  mcpConnections: (body: unknown) =>
    isRecord(body) &&
    Array.isArray(body.connections) &&
    getDenExternalMcpConnections(body).length === body.connections.length,
  mcpConnectStart: (body: unknown) =>
    getDenMcpConnectionConnectStart(body) !== null,
  // Both readers: the server's provider sync throws on any bad provider; the app's list drops one.
  llmProviders: (body: unknown) =>
    passes(() => parseProviderList(body)) &&
    isRecord(body) &&
    Array.isArray(body.llmProviders) &&
    getDenOrgLlmProviders(body).length === body.llmProviders.length,
  // `listed` is the provider as the list returned it; the connect id must equal it.
  llmProviderConnect: (connect: unknown, listed: unknown) =>
    passes(() => {
      const [provider] = parseProviderList({ llmProviders: [listed] });
      if (provider === undefined) throw new Error("no listed provider");
      parseProviderConnection(connect, provider);
    }),
  // normalizeDesktopConfig isn't self-contained (zod plus ~15 schemas), so only the record check is copied.
  desktopConfig: (body: unknown) => isRecord(body),
};

export const SESSION_ENDING_CODES: readonly string[] = [
  ...DEN_SESSION_TERMINATION_CODES,
];

/** Would the client treat this error response as "signed out"? */
export function isSessionEnding(status: number, body: unknown): boolean {
  return isDenSessionRevokedError(new DenApiError(status, errorCode(body), ""));
}
