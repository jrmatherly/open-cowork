import {
  automationCloudTargetSchema,
  automationDesktopRunnerAssignmentSchema,
  automationDesktopRunnerPresenceSchema,
  automationDetailSchema,
  automationListSchema,
  automationRunnerHeartbeatResponseSchema,
  automationRunnerTokenResponseSchema,
  automationRunnerWorkResponseSchema,
  automationRunReceiptSchema,
  automationRunSchema,
  automationSharingSchema,
  desktopRunnerInventoryResponseSchema,
  remoteSessionAnswerInputSchema,
  remoteSessionCommandClaimResponseSchema,
  remoteSessionCommandCompleteResponseSchema,
  remoteSessionCommandSessionReportResponseSchema,
  remoteSessionPendingSchema,
  remoteSessionReadResultSchema,
  remoteSessionRequestClaimResponseSchema,
  remoteSessionRequestCompleteResponseSchema,
  remoteSessionRequestPendingResponseSchema,
  remoteSessionStatusResultSchema,
  runnerSessionReportResponseSchema,
  sharedAutomationListSchema,
} from "./openwork-client/automations.js";
import { skillTrigger } from "./openwork-client/capability-inventory.js";
import {
  cloudChatBindingSchema,
  cloudChatComposerSchema,
  cloudChatComputersSchema,
  cloudChatListSchema,
  cloudChatLiveReplySchema,
  cloudChatRunsSchema,
  cloudChatSchema,
  cloudChatTurnSchema,
  createCloudChatSchema,
} from "./openwork-client/cloud-chats.js";
import {
  parseProviderConnection,
  parseProviderList,
} from "./openwork-client/cloud-provider-sync.js";
import {
  computerCommandClaimResponseSchema,
  computerCommandCompleteResponseSchema,
  computerCommandListResponseSchema,
  computerExecutionSchema,
  computerListResponseSchema,
  computerRunnerAccessResponseSchema,
  computerSourceListResponseSchema,
} from "./openwork-client/computers.js";
import { connectionActionPayloadSchema } from "./openwork-client/connection-action.js";
import { parseDenLibraryOrgDirectory } from "./openwork-client/den-library.js";
import { getDenOrgLlmProviders } from "./openwork-client/den-llm-providers.js";
import {
  DEN_SESSION_TERMINATION_CODES,
  DenApiError,
  deploymentFeatures,
  errorCode,
  getAssignedMarketplaceCapabilities,
  getDenOrgGatewayProviders,
  getMeLibraryPlugins,
  getOrgList,
  getOrgPluginResolved,
  getToken,
  getUser,
  hasModeledObjectType,
  isDenSessionRevokedError,
  isRecord,
  parseDenMcpToken,
  readRuntimeConfigDenApiUrl,
} from "./openwork-client/den-parsers.js";
import {
  desktopBrandFieldsSchema,
  desktopBrowserUploadPermissionsSchema,
  desktopConfigSchema,
  desktopManagedOpencodeConfigSchema,
  onboardingPromptDescriptionsSchema,
  onboardingPromptsSchema,
} from "./openwork-client/desktop-policies.js";
import {
  deviceCodeChecks,
  deviceLoginEnabled,
  deviceTokenApproved,
  enrollChecks,
} from "./openwork-client/device-login.js";
import { deviceShareOptionsSchema } from "./openwork-client/device-provider-share.js";
import { parseDownloadInfo } from "./openwork-client/drive-files.js";
import { gatewayMemberUsageResponseSchema } from "./openwork-client/gateway-member-usage.js";
import {
  gatewayUsageResetRequestSchema,
  gatewayUsageStatusSchema,
} from "./openwork-client/gateway-usage-limits.js";
import { isGoogleDriveUploadSessionUrl } from "./openwork-client/google-drive-upload.js";
import { isEngineV2PermissionRule } from "./openwork-client/managed-opencode-v2.js";
import { secureMcpAppHtml } from "./openwork-client/mcp-app-html.js";
import {
  getDenExternalMcpConnections,
  getDenMcpConnectionConnectStart,
} from "./openwork-client/mcp-connections.js";
import {
  claimNotificationResponseSchema,
  notificationListSchema,
} from "./openwork-client/notifications.js";
import {
  personalAgentChatResponseSchema,
  personalAgentChatTurnResponseSchema,
  personalAgentDetailSchema,
  personalAgentImageSchema,
  personalAgentListSchema,
  personalAgentMemorySchema,
  personalAgentPendingChangeSchema,
  personalAgentRequestListSchema,
  personalAgentRequestSchema,
  personalAgentRunListSchema,
  personalAgentRunResponseSchema,
  personalAgentShareListSchema,
  personalAgentStandingChatSchema,
  personalAgentToolCatalogSchema,
} from "./openwork-client/personal-agents.js";
import { pluginAgentSchema } from "./openwork-client/plugin-agents.js";
import { memberPromptsSchema } from "./openwork-client/prompts.js";
import {
  remoteDeviceDesktopReportResponseSchema,
  remoteDeviceDetailResponseSchema,
  remoteDeviceDisconnectResponseSchema,
  remoteDeviceListResponseSchema,
  remoteDeviceResponseSchema,
} from "./openwork-client/remote-devices.js";
import {
  parseCommand,
  parseRequest,
} from "./openwork-client/remote-session-protocol.js";
import { skillIndexSchema } from "./openwork-client/skill-catalog.js";
import {
  savedAppDetailSchema,
  savedAppSummarySchema,
} from "./openwork-client/workflows.js";

// The client's checks throw where it rejects a body; here that means "not accepted".
function passes(check: () => unknown): boolean {
  try {
    check();
    return true;
  } catch {
    return false;
  }
}

// The desktop keeps only the rules that pass its guard (c: managed-opencode-v2.ts:330); we require none dropped.
function managedConfigKept(value: unknown): boolean {
  const config =
    desktopManagedOpencodeConfigSchema.safeParse(value).data?.config;
  if (config === undefined) return false;
  const { permissions, policies } = config;
  if (permissions === undefined && policies === undefined) return false;
  return (
    (permissions === undefined ||
      (Array.isArray(permissions) &&
        permissions.every(isEngineV2PermissionRule))) &&
    // new code: the client only checks that `policies` is a list (managed-opencode-config.ts:174).
    (policies === undefined ||
      (Array.isArray(policies) &&
        policies.every(
          (p) =>
            isRecord(p) &&
            p.action === "tool.use" &&
            typeof p.resource === "string" &&
            (p.effect === "allow" || p.effect === "deny"),
        )))
  );
}

// Stricter than the client's verifyInventory filters (den.ts:3718, :4667), which drop bad items; we require none dropped.
const keepsEveryItem =
  (read: (body: unknown) => unknown[]) =>
  (body: unknown): boolean =>
    isRecord(body) &&
    Array.isArray(body.items) &&
    read(body).length === body.items.length;

const everyItemParses = (
  body: unknown,
  schema: { safeParse: (item: unknown) => { success: boolean } },
): body is Record<string, unknown> =>
  isRecord(body) &&
  Array.isArray(body.items) &&
  body.items.every((item) => schema.safeParse(item).success);

// The client reads `"request" in <answer>` as "a request was filed instead" (agent-rename.tsx:27, agent-start.ts:66).
const hasNoRequest = (body: unknown) => isRecord(body) && !("request" in body);

// The client casts agent answers, so a zod default would hide a key it reads unguarded.
const DETAIL_KEYS = [
  "routines",
  "role",
  "owner",
  "spend",
  "audience",
  "sharedWith",
  "openRequestCount",
  "listed",
  "canShare",
];
const isAgentDetail = (body: unknown): boolean =>
  hasNoRequest(body) &&
  isRecord(body) &&
  DETAIL_KEYS.every((key) => key in body) &&
  isRecord(body.revision) &&
  isRecord(body.revision.toolPolicy) &&
  isRecord(body.revision.toolPolicy.connections) &&
  isRecord(body.revision.toolPolicy.tools) &&
  personalAgentDetailSchema.safeParse(body).success;

const parses =
  (schema: { safeParse: (body: unknown) => { success: boolean } }) =>
  (body: unknown) =>
    schema.safeParse(body).success;

/** Would the desktop frame this saved-app HTML? Its saved-app CSP lists are always empty. */
export const isServableMcpAppHtml = (html: string) =>
  passes(() =>
    secureMcpAppHtml({
      html,
      csp: {
        connectDomains: [],
        resourceDomains: [],
        frameDomains: [],
        baseUriDomains: [],
      },
    }),
  );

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
  // getOrgFeatures keeps only boolean values; a dropped key would leave its feature off.
  orgFeatures: (body: unknown) =>
    isRecord(body) &&
    isRecord(body.features) &&
    Object.keys(deploymentFeatures(body)).length ===
      Object.keys(body.features).length,
  // normalizeDesktopConfig isn't self-contained (zod plus ~15 schemas), so only the record check is copied.
  desktopConfig: (body: unknown) => isRecord(body),
  // The client's normalizers drop a field that fails its schema, so each present one must pass.
  desktopConfigFields: (body: unknown) =>
    isRecord(body) &&
    (body.onboardingPrompts === undefined ||
      onboardingPromptsSchema.safeParse(body.onboardingPrompts).success) &&
    (body.onboardingPromptDescriptions === undefined ||
      onboardingPromptDescriptionsSchema.safeParse(
        body.onboardingPromptDescriptions,
      ).success) &&
    (body.browserUploadPermissions === undefined ||
      desktopBrowserUploadPermissionsSchema.safeParse(
        body.browserUploadPermissions,
      ).success) &&
    (body.opencodeV2Only === undefined ||
      typeof body.opencodeV2Only === "boolean") &&
    (body.allowCustomProviders === undefined ||
      typeof body.allowCustomProviders === "boolean") &&
    (body.allowLocalModels === undefined ||
      typeof body.allowLocalModels === "boolean") &&
    (body.dashboardEnabled === undefined ||
      typeof body.dashboardEnabled === "boolean") &&
    (body.allowedDesktopVersions === undefined ||
      (Array.isArray(body.allowedDesktopVersions) &&
        body.allowedDesktopVersions.every((v) => typeof v === "string"))) &&
    (body.managedOpencodeConfig === undefined ||
      managedConfigKept(body.managedOpencodeConfig)) &&
    desktopBrandFieldsSchema.safeParse(body).success,
  desktopConfigStrict: parses(desktopConfigSchema),
  // den.ts listSavedApps: the client throws unless enabled is a boolean and every item parses.
  savedAppList: (body: unknown) =>
    isRecord(body) &&
    typeof body.enabled === "boolean" &&
    Array.isArray(body.items) &&
    body.items.every((item) => savedAppSummarySchema.safeParse(item).success),
  savedAppDetail: parses(savedAppDetailSchema),
  artifactHtml: isServableMcpAppHtml,
  // Stricter than the client, which quietly turns a missing or mistyped field into null, false or [].
  driveDescribe: (body: unknown) =>
    isRecord(body) &&
    passes(() => {
      const read = parseDownloadInfo(body);
      for (const part of ["file", "download"] as const) {
        const sent = body[part] as Record<string, unknown>;
        // Google files have no driveId; the parser fills it in.
        for (const [key, value] of Object.entries(read[part]))
          if (
            key !== "driveId" &&
            JSON.stringify(value) !== JSON.stringify(sent[key])
          )
            throw new Error(`${part}.${key} was changed`);
      }
    }),
  // `size` is the byte count the client asked to upload.
  driveUploadSession: (body: unknown, size: number) =>
    isRecord(body) &&
    typeof body.uploadUrl === "string" &&
    isGoogleDriveUploadSessionUrl(body.uploadUrl) &&
    body.size === size &&
    (body.replaces === undefined ||
      (isRecord(body.replaces) &&
        (body.replaces.previousRevision === null ||
          typeof body.replaces.previousRevision === "string"))),
  // This reader throws on any bad provider, so it never drops one.
  gatewayProviders: (body: unknown) =>
    passes(() => getDenOrgGatewayProviders(body)),
  marketplaceCapabilities: keepsEveryItem(getAssignedMarketplaceCapabilities),
  meLibrary: keepsEveryItem(getMeLibraryPlugins),
  // One plugin's body from /v1/resolved-plugins: every item must stay a skill the client can mount under its own name.
  resolvedPluginSkills: (body: unknown) => {
    if (!isRecord(body) || !Array.isArray(body.items)) return false;
    const { memberships } = getOrgPluginResolved({ id: "", name: "" }, body);
    return (
      memberships.length === body.items.length &&
      body.items.every(
        (item) => isRecord(item) && hasModeledObjectType(item.configObject),
      ) &&
      memberships.every(
        ({ configObject: o }) =>
          o?.objectType === "skill" && skillTrigger(o) === o.id,
      )
    );
  },
  // A member's own skill: the client builds its capability from our ids and mounts it under its title.
  resolvedMemberSkill: (body: unknown) => {
    const { memberships } = getOrgPluginResolved({ id: "", name: "" }, body);
    const o = memberships[0]?.configObject;
    return (
      memberships.length === 1 &&
      o?.objectType === "skill" &&
      skillTrigger(o) === o.title
    );
  },
  deviceShareOptions: (body: unknown) =>
    deviceShareOptionsSchema.safeParse(body).success,
  gatewayUsageStatus: (body: unknown) =>
    gatewayUsageStatusSchema.safeParse(body).success,
  gatewayUsageResetRequest: (body: unknown) =>
    gatewayUsageResetRequestSchema.safeParse(body).success,
  gatewayMemberUsage: (body: unknown) =>
    gatewayMemberUsageResponseSchema.safeParse(body).success,
  /** `connectionStatus` in a capability tool's result: the native connect card. */
  connectionStatus: parses(connectionActionPayloadSchema),
  memberPrompts: (body: unknown) => memberPromptsSchema.safeParse(body).success,
  remoteDevices: parses(remoteDeviceListResponseSchema),
  remoteDevice: parses(remoteDeviceResponseSchema),
  remoteDeviceDetail: parses(remoteDeviceDetailResponseSchema),
  /** The answer to a desktop's report about itself. */
  remoteDeviceReport: parses(remoteDeviceDesktopReportResponseSchema),
  remoteDeviceDisconnect: parses(remoteDeviceDisconnectResponseSchema),
  computerList: parses(computerListResponseSchema),
  computerSourceList: parses(computerSourceListResponseSchema),
  computerExecution: parses(computerExecutionSchema),
  computerCommandList: parses(computerCommandListResponseSchema),
  computerCommandClaim: parses(computerCommandClaimResponseSchema),
  /** Stricter than the client, which ignores this body. */
  computerCommandComplete: parses(computerCommandCompleteResponseSchema),
  computerRunnerAccess: parses(computerRunnerAccessResponseSchema),
  // computers/sharing.ts:128 checks only this, and retries on anything else.
  computerAccessReportOk: (body: unknown) => isRecord(body) && body.ok === true,
  skillIndex: (body: unknown) => skillIndexSchema.safeParse(body).success,
  // Stricter than the client, which drops a bad entry silently; a server test must catch it.
  pluginAgentIndex: (body: unknown) =>
    isRecord(body) &&
    Array.isArray(body.agents) &&
    body.agents.every((agent) => pluginAgentSchema.safeParse(agent).success),
  automationList: (body: unknown) =>
    automationListSchema.safeParse(body).success,
  automationDetail: (body: unknown) =>
    hasNoRequest(body) && automationDetailSchema.safeParse(body).success,
  automationRun: (body: unknown) =>
    isRecord(body) && automationRunSchema.safeParse(body.run).success,
  // A run history is one page: we never send a cursor.
  automationRunList: (body: unknown) =>
    everyItemParses(body, automationRunSchema) && body.nextCursor === null,
  // Only the cloud target is copied: we never send a desktop item.
  automationRunners: (body: unknown) =>
    everyItemParses(body, automationCloudTargetSchema),
  automationRunReceipt: (body: unknown) =>
    automationRunReceiptSchema.safeParse(body).success,
  automationSharing: (body: unknown) =>
    automationSharingSchema.safeParse(body).success,
  sharedAutomationList: (body: unknown) =>
    sharedAutomationListSchema.safeParse(body).success,
  personalAgentDetail: isAgentDetail,
  personalAgentList: (body: unknown) =>
    personalAgentListSchema.safeParse(body).success &&
    isRecord(body) &&
    Array.isArray(body.items) &&
    body.items.every(isAgentDetail),
  personalAgentChat: parses(personalAgentChatResponseSchema),
  personalAgentStandingChat: parses(personalAgentStandingChatSchema),
  personalAgentTurn: parses(personalAgentChatTurnResponseSchema),
  personalAgentImage: parses(personalAgentImageSchema),
  personalAgentToolCatalog: parses(personalAgentToolCatalogSchema),
  personalAgentMemory: parses(personalAgentMemorySchema),
  personalAgentRequest: parses(personalAgentRequestSchema),
  personalAgentRequestList: parses(personalAgentRequestListSchema),
  personalAgentRunResponse: parses(personalAgentRunResponseSchema),
  personalAgentRunList: parses(personalAgentRunListSchema),
  personalAgentShareList: parses(personalAgentShareListSchema),
  personalAgentPendingChange: parses(personalAgentPendingChangeSchema),
  // Stricter than the client, which shows a member's id when the name and email are missing.
  orgDirectory: (body: unknown): boolean => {
    const { members } = parseDenLibraryOrgDirectory(body);
    return members.length > 0 && members.every((m) => m.name !== m.id);
  },
  remoteSessionStatusResult: parses(remoteSessionStatusResultSchema),
  remoteSessionReadResult: parses(remoteSessionReadResultSchema),
  remoteSessionPending: parses(remoteSessionPendingSchema),
  remoteSessionAnswer: parses(remoteSessionAnswerInputSchema),
  runnerToken: parses(automationRunnerTokenResponseSchema),
  runnerWork: parses(automationRunnerWorkResponseSchema),
  runnerPresence: parses(automationDesktopRunnerPresenceSchema),
  // The client reads the assignment out of `{assignment}` without a schema for the envelope.
  desktopRunClaim: (body: unknown) =>
    isRecord(body) &&
    automationDesktopRunnerAssignmentSchema.safeParse(body.assignment).success,
  desktopRunHeartbeat: parses(automationRunnerHeartbeatResponseSchema),
  runnerInventoryAck: parses(desktopRunnerInventoryResponseSchema),
  runnerSessionReportAck: parses(runnerSessionReportResponseSchema),
  // The desktop's journal reads an assignment with a parser of its own, which refuses a key it does not know.
  remoteSessionCommandClaim: (body: unknown) =>
    isRecord(body) &&
    remoteSessionCommandClaimResponseSchema.safeParse(body).success &&
    passes(() => parseCommand(body.assignment)),
  remoteSessionCommandAck: parses(remoteSessionCommandCompleteResponseSchema),
  remoteSessionProgressAck: parses(
    remoteSessionCommandSessionReportResponseSchema,
  ),
  remoteSessionRequestPending: parses(
    remoteSessionRequestPendingResponseSchema,
  ),
  remoteSessionRequestClaim: (body: unknown) =>
    isRecord(body) &&
    remoteSessionRequestClaimResponseSchema.safeParse(body).success &&
    passes(() => parseRequest(body.assignment)),
  remoteSessionRequestAck: parses(remoteSessionRequestCompleteResponseSchema),
  cloudChat: parses(cloudChatSchema),
  cloudChatList: parses(cloudChatListSchema),
  cloudChatComposer: parses(cloudChatComposerSchema),
  cloudChatCreateRequest: parses(createCloudChatSchema),
  cloudChatTurn: parses(cloudChatTurnSchema),
  cloudChatLiveReply: parses(cloudChatLiveReplySchema),
  cloudChatRuns: parses(cloudChatRunsSchema),
  cloudChatComputers: parses(cloudChatComputersSchema),
  cloudChatBinding: parses(cloudChatBindingSchema),
  notificationList: parses(notificationListSchema),
  notificationClaim: parses(claimNotificationResponseSchema),
};

export const SESSION_ENDING_CODES: readonly string[] = [
  ...DEN_SESSION_TERMINATION_CODES,
];

/** Would the client treat this error response as "signed out"? */
export function isSessionEnding(status: number, body: unknown): boolean {
  return isDenSessionRevokedError(new DenApiError(status, errorCode(body), ""));
}
