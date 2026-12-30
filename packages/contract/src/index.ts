import { readdirSync, readFileSync } from "node:fs";

export {
  accepts,
  isServableMcpAppHtml,
  isSessionEnding,
  SESSION_ENDING_CODES,
} from "./accepts.js";
export type {
  RemoteSessionAnswerInput,
  RemoteSessionPending,
  RemoteSessionReadResult,
  RemoteSessionStatusRequest,
  RemoteSessionThreadState,
  RemoteSessionThreadStatus,
  RemoteSessionTranscriptMessage,
  RemoteSessionTranscriptPart,
} from "./openwork-client/automations.js";
export {
  automationDesktopRunnerRegistrationSchema,
  automationDesktopRunnerResultSchema,
  automationErrorSchema,
  automationRunnerEventRequestSchema,
  automationRunnerHeartbeatRequestSchema,
  automationRunnerNotificationSchema,
  createCloudAutomationSchema,
  desktopRunnerInventorySchema,
  legacyCreateAutomationSchema,
  remoteSessionAnswerInputSchema,
  remoteSessionCommandCompleteRequestSchema,
  remoteSessionCommandSessionReportSchema,
  remoteSessionPendingSchema,
  remoteSessionReadResultSchema,
  remoteSessionRequestCompleteRequestSchema,
  remoteSessionStatusRequestSchema,
  remoteSessionStatusResultSchema,
  runAutomationNowSchema,
  runnerSessionReportSchema,
  updateAutomationSchema,
} from "./openwork-client/automations.js";
export {
  type CloudChatLiveReply,
  cloudChatFileInfoSchema,
  cloudChatFilesSchema,
  cloudChatLiveCursorSchema,
  cloudChatModelIdSchema,
  cloudChatSelectionSchema,
} from "./openwork-client/cloud-chats.js";
export { OPENWORK_CLOUD_MCP_NAME } from "./openwork-client/cloud-mcp-health.js";
export {
  type ComputerSharingSettings,
  computerSharingSettingsSchema,
} from "./openwork-client/computer-sharing.js";
export {
  COMPUTER_COMMAND_PICKUP_MS,
  COMPUTER_COMMAND_RETENTION_MS,
  COMPUTER_OUTPUT_MAX_BYTES,
  COMPUTER_SHELL_RUNNER_CAPABILITY,
  type Computer,
  type ComputerAccessReport,
  type ComputerCommandAssignment,
  type ComputerCommandCompleteRequest,
  type ComputerExecution,
  type ComputerPolicy,
  type ComputerRefusalCode,
  type ComputerRunnerAccessResponse,
  type ComputerToolCall,
  type ComputerToolName,
  computerAccessReportSchema,
  computerCommandCompleteRequestSchema,
  computerExecutionSchema,
  computerSourceCommandRequestSchema,
  type ListedComputer,
} from "./openwork-client/computers.js";
export {
  computerActionForToolCall,
  computerState,
  decide,
  notPickedUpMessage,
  offlineMessage,
  projectComputer,
  refusal,
} from "./openwork-client/computers-logic.js";
export {
  queueExecutor,
  runIncomingAssignment,
} from "./openwork-client/computers-runner.js";
export type { ConnectionActionPayload } from "./openwork-client/connection-action.js";
export {
  parseDenLibraryAccessGrants,
  parseDenLibraryItems,
  parseDenLibraryPluginFiles,
  parseDenPluginListAccess,
} from "./openwork-client/den-library.js";
export type { GatewayMemberUsageResponse } from "./openwork-client/gateway-member-usage.js";
export type {
  GatewayUsageBucket,
  GatewayUsageResetRequest,
  GatewayUsageStatus,
} from "./openwork-client/gateway-usage-limits.js";
export {
  GOOGLE_DRIVE_CONVERTIBLE_MIME_TYPES,
  GOOGLE_DRIVE_EXPORT_FORMATS,
  GOOGLE_DRIVE_PULL_CHUNK_BYTES,
  GOOGLE_DRIVE_PULL_MAX_BYTES,
  GOOGLE_DRIVE_UPLOAD_MAX_BYTES,
  isGoogleDriveUploadSessionUrl,
} from "./openwork-client/google-drive-upload.js";
export { parseDenAuthDeepLink } from "./openwork-client/links.js";
export {
  MANAGED_OPENCODE_CONFIG_APPLIED_HEADER,
  MANAGED_OPENCODE_CONFIG_CAPABILITY_HEADER,
  MANAGED_OPENCODE_CONFIG_RESTORED_HEADER,
} from "./openwork-client/managed-opencode-config.js";
export { isEngineV2PermissionRule } from "./openwork-client/managed-opencode-v2.js";
export { secureMcpAppHtml } from "./openwork-client/mcp-app-html.js";
export {
  connectionNeedsReconnect,
  connectPollOutcome,
} from "./openwork-client/mcp-connections.js";
export {
  NOTIFICATION_KEY_MAX,
  NOTIFICATION_MESSAGE_MAX,
  NOTIFICATION_TITLE_MAX,
} from "./openwork-client/notifications.js";
export {
  createPersonalAgentRoutineSchema,
  createPersonalAgentSchema,
  decidePersonalAgentRequestSchema,
  personalAgentChangeSchema,
  runPersonalAgentNowSchema,
  sendPersonalAgentChatMessageSchema,
  setPersonalAgentShareSchema,
  updatePersonalAgentRoutineSchema,
  updatePersonalAgentSchema,
} from "./openwork-client/personal-agents.js";
export {
  COMPUTER_DISCONNECTED_ERROR,
  REMOTE_DEVICE_ONLINE_WINDOW_MS,
  REMOTE_DEVICE_REPORT_INTERVAL_SECONDS,
  type RemoteDevice,
  remoteDeviceAvailability,
  remoteDeviceDesktopReportSchema,
  remoteDeviceUpdateRequestSchema,
} from "./openwork-client/remote-devices.js";

// Read at runtime so src/ (tests) and dist/ (consumers) share the one fixtures/ folder.
const dir = new URL("../fixtures/", import.meta.url);

/** Example response bodies the server must emit, keyed by file stem. */
export const fixtures: Readonly<Record<string, unknown>> = Object.fromEntries(
  readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => [
      f.slice(0, -".json".length),
      JSON.parse(readFileSync(new URL(f, dir), "utf8")),
    ]),
);

/**
 * Every org-server call the stock desktop makes, as "METHOD /path" with :p for a parameter.
 * client-paths.tsv is generated by scripts/client-paths.mjs from the MIT client. Read on call:
 * only tests need it, and the server imports this package at startup.
 */
export function clientCalls(): ReadonlySet<string> {
  return new Set(
    readFileSync(new URL("../client-paths.tsv", import.meta.url), "utf8")
      .split("\n")
      .filter((l) => l !== "" && !l.startsWith("#"))
      .map((l) => l.split("\t").slice(0, 2).join(" ")),
  );
}
