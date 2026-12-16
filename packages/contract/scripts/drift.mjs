#!/usr/bin/env node
// Checks that each body copied from the OpenWork MIT client still matches its source.
// Usage: node scripts/drift.mjs <openwork clone at the pinned commit>
// A copy matches when some run of lines in our file equals the source lines, ignoring only
// a uniform indent shift (wrappers nest a few copied statements one level deeper or shallower).
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PINNED = "06b12b4e7d54f434e443ac61c998729b5784a846"; // v0.18.79
const LIB = "apps/app/src/app/lib";
const OURS = new URL("../src/openwork-client/", import.meta.url);

// [our file, source file, first line, last line, what it is]
const COPIES = [
  ["den-parsers.ts", `${LIB}/den.ts`, 301, 308, "DenOrgRole, DenOrgSummary"],
  ["den-parsers.ts", `${LIB}/den.ts`, 381, 389, "DenMcpToken"],
  [
    "den-parsers.ts",
    `${LIB}/den.ts`,
    497,
    501,
    "DenDesktopHandoffExchangeOrganization",
  ],
  [
    "den-parsers.ts",
    `${LIB}/den.ts`,
    549,
    585,
    "DenApiError, DEN_SESSION_TERMINATION_CODES, isDenSessionRevokedError, isRecord",
  ],
  ["den-parsers.ts", `${LIB}/den.ts`, 711, 723, "normalizeDenBaseUrl"],
  ["den-parsers.ts", `${LIB}/den.ts`, 974, 978, "readRuntimeConfigDenApiUrl"],
  [
    "den-parsers.ts",
    `${LIB}/den.ts`,
    1753,
    1828,
    "getUser, getToken, getExchangeOrganization, getExchangeConnectEnabled, getOrgList",
  ],
  ["den-parsers.ts", `${LIB}/den.ts`, 1889, 1911, "parseDenMcpToken"],
  ["den-parsers.ts", `${LIB}/den.ts`, 2888, 2888, "requestJson error code"],
  ["den-parsers.ts", `${LIB}/den.ts`, 4091, 4092, "getOrgFeatures filter"],
  [
    "den-parsers.ts",
    `${LIB}/den.ts`,
    4068,
    4069,
    "getDeploymentFeatures filter",
  ],
  ["device-login.ts", `${LIB}/den-device-login.ts`, 26, 28, "record"],
  [
    "device-login.ts",
    `${LIB}/device-login-flow.ts`,
    37,
    39,
    "record (identical copy)",
  ],
  [
    "device-login.ts",
    `${LIB}/den-device-login.ts`,
    84,
    87,
    "readDeviceLoginDeployment payload check",
  ],
  [
    "device-login.ts",
    `${LIB}/den-device-login.ts`,
    116,
    119,
    "enroll /v1/me check",
  ],
  [
    "device-login.ts",
    `${LIB}/den-device-login.ts`,
    121,
    123,
    "enroll /v1/me/orgs check",
  ],
  [
    "device-login.ts",
    `${LIB}/device-login-flow.ts`,
    145,
    145,
    "device code response check",
  ],
  [
    "device-login.ts",
    `${LIB}/device-login-flow.ts`,
    181,
    181,
    "device token approval check",
  ],
  ["links.ts", `${LIB}/openwork-links.ts`, 3, 6, "DenAuthDeepLink"],
  [
    "links.ts",
    `${LIB}/openwork-links.ts`,
    22,
    61,
    "isSupportedDeepLinkProtocol, parseDenAuthDeepLink",
  ],
  // P4 Task 20: the connections contract. Each row names its full source path.
  ["mcp-connections.ts", `${LIB}/den.ts`, 428, 457, "DenExternalMcpConnection"],
  ["mcp-connections.ts", `${LIB}/den.ts`, 459, 467, "DenExternalMcpPreset"],
  [
    "mcp-connections.ts",
    `${LIB}/den.ts`,
    469,
    472,
    "DenMcpConnectionConnectStart",
  ],
  ["mcp-connections.ts", `${LIB}/den.ts`, 605, 609, "readStringArray"],
  [
    "mcp-connections.ts",
    `${LIB}/den.ts`,
    2085,
    2105,
    "CONNECTION_READINESS_FAILURES, parseConnectionReadiness",
  ],
  [
    "mcp-connections.ts",
    `${LIB}/den.ts`,
    2107,
    2205,
    "connection, preset and connect-start parsers",
  ],
  [
    "mcp-connections.ts",
    "apps/app/src/react-app/domains/connections/connection-sign-in-problem.ts",
    3,
    82,
    "providerSettingsLink, problemFrom, connectPollOutcome",
  ],
  [
    "mcp-connections.ts",
    "packages/types/src/den/connection-state.ts",
    31,
    33,
    "connectionNeedsReconnect",
  ],
  // P5 Task 8: the LLM provider contract. Each row names its full source path.
  [
    "cloud-provider-sync.ts",
    "apps/server/src/cloud-provider-sync.ts",
    38,
    38,
    "JsonRecord",
  ],
  [
    "cloud-provider-sync.ts",
    "apps/server/src/cloud-provider-sync.ts",
    120,
    145,
    "DenProviderModel, DenProvider, DenProviderConnection",
  ],
  [
    "cloud-provider-sync.ts",
    "apps/server/src/cloud-provider-sync.ts",
    213,
    337,
    "isRecord .. parseProviderConnection",
  ],
  [
    "den-llm-providers.ts",
    `${LIB}/den.ts`,
    398,
    426,
    "DenOrgLlmProviderModel, DenOrgLlmProviderAccess, DenOrgLlmProvider",
  ],
  ["den-llm-providers.ts", `${LIB}/den.ts`, 2313, 2316, "parseStringList"],
  [
    "den-llm-providers.ts",
    `${LIB}/den.ts`,
    1913,
    1991,
    "parseJsonRecord .. getDenOrgLlmProviders",
  ],
  // Desktop settings plan, Task 1: the Settings pages' reads. Each row names its full source path.
  ["den-parsers.ts", `${LIB}/den.ts`, 1993, 2020, "getDenOrgGatewayProviders"],
  [
    "den-parsers.ts",
    `${LIB}/den.ts`,
    2236,
    2242,
    "parsePluginConfigObjectType",
  ],
  [
    "den-parsers.ts",
    `${LIB}/den.ts`,
    2668,
    2688,
    "getAssignedMarketplaceCapabilities",
  ],
  ["den-parsers.ts", `${LIB}/den.ts`, 2690, 2702, "getMeLibraryPlugins"],
  // Cloud skills catalog, Task 7: the Library's resolved org skills plugin.
  [
    "den-parsers.ts",
    `${LIB}/den.ts`,
    2244,
    2271,
    "parsePluginConfigObjectVersion, parsePluginConfigObject",
  ],
  ["den-parsers.ts", `${LIB}/den.ts`, 2620, 2631, "parsePluginMembership"],
  [
    "den-parsers.ts",
    `${LIB}/den.ts`,
    2654,
    2666,
    "getOrgPluginResolved, hasModeledObjectType",
  ],
  [
    "capability-inventory.ts",
    "apps/app/src/react-app/domains/session/surface/connect-capability-inventory.ts",
    112,
    115,
    "skillTrigger",
  ],
  [
    "device-provider-share.ts",
    "packages/types/src/den/device-provider-share.ts",
    1,
    44,
    "whole file",
  ],
  [
    "gateway-usage-limits.ts",
    "packages/types/src/den/gateway-usage-limits.ts",
    1,
    1,
    "zod import",
  ],
  [
    "gateway-usage-limits.ts",
    "packages/types/src/den/gateway-usage-limits.ts",
    3,
    4,
    "gatewayUsageTimeframeSchema",
  ],
  [
    "gateway-usage-limits.ts",
    "packages/types/src/den/gateway-usage-limits.ts",
    118,
    200,
    "GatewayUsageResetStatus .. GatewayUsageStatus",
  ],
  [
    "gateway-usage-limits.ts",
    "packages/types/src/den/gateway-usage-limits.ts",
    221,
    221,
    "moneySchema",
  ],
  [
    "gateway-usage-limits.ts",
    "packages/types/src/den/gateway-usage-limits.ts",
    260,
    314,
    "bucket, provider usage and status schemas",
  ],
  // Cloud skills catalog, Task 5: the skill index the desktop reads from skill://index.json.
  [
    "skill-catalog.ts",
    "apps/server/src/connect-skill-catalog.ts",
    17,
    17,
    "SKILL_INDEX_SCHEMA",
  ],
  [
    "skill-catalog.ts",
    "apps/server/src/connect-skill-catalog.ts",
    28,
    50,
    "skillIndexSchema",
  ],
  // Cloud skills catalog, Task 8: the member's own usage, GET /v1/gateway/usage/me.
  [
    "gateway-member-usage.ts",
    "packages/types/src/den/gateway-member-usage.ts",
    1,
    1,
    "zod import",
  ],
  [
    "gateway-member-usage.ts",
    "packages/types/src/den/gateway-member-usage.ts",
    14,
    45,
    "countSchema .. gatewayMemberUsageReportSchema",
  ],
  [
    "gateway-member-usage.ts",
    "packages/types/src/den/gateway-member-usage.ts",
    52,
    59,
    "gatewayMemberTokenMixSchema",
  ],
  [
    "gateway-member-usage.ts",
    "packages/types/src/den/gateway-member-usage.ts",
    62,
    83,
    "priceSchema .. gatewayMemberModelSchema",
  ],
  [
    "gateway-member-usage.ts",
    "packages/types/src/den/gateway-member-usage.ts",
    86,
    91,
    "gatewayMemberUsageResponseSchema, GatewayMemberUsageResponse",
  ],
  // Cloud skills catalog, Task 9: the org prompt, GET /v1/me/prompts.
  ["prompts.ts", "packages/types/src/den/prompts.ts", 1, 1, "zod import"],
  [
    "prompts.ts",
    "packages/types/src/den/prompts.ts",
    21,
    21,
    "ORG_PROMPT_MAX_LENGTH",
  ],
  [
    "prompts.ts",
    "packages/types/src/den/prompts.ts",
    69,
    87,
    "ORG_PROMPT_SOURCES .. memberPromptsSchema, MemberPrompts",
  ],
  // Cloud skills catalog, Task 10: onboarding prompts in GET /v1/me/desktop-config.
  [
    "desktop-policies.ts",
    "packages/types/src/den/desktop-policies.ts",
    1,
    1,
    "zod import",
  ],
  [
    "desktop-policies.ts",
    "packages/types/src/den/desktop-policies.ts",
    202,
    210,
    "onboardingPromptsSchema, onboardingPromptDescriptionsSchema",
  ],
  // Task 11: browser upload permissions in GET /v1/me/desktop-config.
  [
    "desktop-policies.ts",
    "packages/types/src/den/desktop-policies.ts",
    406,
    410,
    "desktopBrowserUploadPermissionsSchema",
  ],
  // Task 12: the brand accent and logo in GET /v1/me/desktop-config.
  [
    "desktop-policies.ts",
    "packages/types/src/den/desktop-policies.ts",
    340,
    363,
    "brandAccentColorValues",
  ],
  [
    "desktop-policies.ts",
    "packages/types/src/den/desktop-policies.ts",
    440,
    442,
    "brandLogoUrl, brandIconUrl, brandAccentColor",
  ],
  // Member cloud automations, Task 2: the automation answers, and the create, update and run-now bodies.
  ["automations.ts", "packages/types/src/automations.ts", 1, 1, "zod import"],
  ["automations.ts", "packages/types/src/automations.ts", 3, 13, "idSchema"],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    15,
    15,
    "automationStateSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    18,
    20,
    "automationRunStatusSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    23,
    23,
    "automationRunTriggerSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    26,
    28,
    "daysOfWeekSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    31,
    32,
    "AUTOMATION_INTERVAL_MIN_HOURS",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    40,
    50,
    "automationIntervalScheduleSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    53,
    53,
    "AUTOMATION_CALENDAR_OFFSET_MAX_MINUTES",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    63,
    72,
    "automationCalendarScheduleSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    74,
    91,
    "scheduledAutomationSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    93,
    96,
    "automationScheduleSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    152,
    156,
    "automationModelSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    168,
    172,
    "automationSavedScriptReferenceSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    175,
    186,
    "automationActionSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    231,
    242,
    "automationNeedsAttentionReasonSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    245,
    261,
    "automationSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    272,
    272,
    "automationWorkspaceIdSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    274,
    288,
    "automationRevisionSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    291,
    309,
    "automationErrorSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    312,
    316,
    "automationUsageSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    319,
    328,
    "automationExecutionThreadSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    336,
    336,
    "automationExecutionTargetSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    436,
    441,
    "automationCloudTargetSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    1029,
    1038,
    "automationMeetingContextSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    1041,
    1042,
    "automationRunTriggerContextSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    1045,
    1072,
    "automationRunSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    1075,
    1077,
    "automationRunEventTypeSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    1080,
    1088,
    "automationRunEventSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    1116,
    1120,
    "createCloudAutomationSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    1132,
    1136,
    "automationSharingSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    1146,
    1154,
    "sharedAutomationSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    1157,
    1160,
    "sharedAutomationListSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    1187,
    1199,
    "updateAutomationSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    1207,
    1209,
    "runAutomationNowSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    1212,
    1219,
    "automationListSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    1246,
    1250,
    "automationDetailSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    1253,
    1258,
    "automationRunReceiptSchema",
  ],
  // Personal agents (C2), Task 2: the transcript parts the agent chat reuses, and the agent schemas.
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    820,
    821,
    "REMOTE_SESSION_TRANSCRIPT_TEXT_MAX_LENGTH, REMOTE_SESSION_TOOL_SUMMARY_MAX_LENGTH",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    823,
    824,
    "REMOTE_SESSION_TRANSCRIPT_PARTS_MAX, REMOTE_SESSION_REASONING_PART_MAX_LENGTH",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    867,
    867,
    "boundedSummarySchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    878,
    898,
    "remoteSessionTranscriptPartSchema",
  ],
  // Remote sessions (C3), Task 2: the status, read, pending and answer schemas.
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    625,
    628,
    "remoteSessionCommandErrorSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    656,
    727,
    "remoteSessionStatusSchema through remoteSessionPendingSummarySchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    738,
    738,
    "REMOTE_SESSION_LATEST_STEP_MAX_LENGTH",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    762,
    811,
    "REMOTE_SESSION_STATUS_THREADS_MAX through remoteSessionStatusResultSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    822,
    822,
    "REMOTE_SESSION_TRANSCRIPT_PAGE_MAX",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    868,
    876,
    "remoteSessionTranscriptToolCallSchema",
  ],
  [
    "automations.ts",
    "packages/types/src/automations.ts",
    899,
    925,
    "RemoteSessionTranscriptPart through remoteSessionReadResultSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    1,
    1,
    "zod import",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    16,
    17,
    "idSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    19,
    20,
    "PERSONAL_AGENT_NAME_MAX_LENGTH",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    22,
    28,
    "PERSONAL_AGENT_ROUTINE_INSTRUCTIONS_MAX_LENGTH",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    30,
    30,
    "PERSONAL_AGENT_TOOL_POLICY_MAX_SCOPE_CHARACTERS",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    36,
    36,
    "personalAgentAccessSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    39,
    41,
    "connectionIdSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    52,
    70,
    "personalAgentToolPolicySchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    75,
    76,
    "personalAgentBriefSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    79,
    80,
    "personalAgentMonthlyBudgetSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    82,
    82,
    "personalAgentStateSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    85,
    85,
    "personalAgentRoleSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    89,
    89,
    "personalAgentShareRoleSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    92,
    95,
    "personalAgentPersonSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    98,
    101,
    "personalAgentShareSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    115,
    128,
    "personalAgentSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    131,
    141,
    "personalAgentRevisionSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    149,
    156,
    "personalAgentAudienceSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    165,
    177,
    "personalAgentRoutineSummarySchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    185,
    196,
    "personalAgentSpendSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    198,
    213,
    "personalAgentDetailSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    216,
    219,
    "personalAgentListSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    228,
    231,
    "personalAgentNeverSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    240,
    243,
    "personalAgentAllowSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    246,
    250,
    "agentAllowSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    252,
    263,
    "createPersonalAgentSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    266,
    273,
    "updatePersonalAgentSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    281,
    290,
    "createPersonalAgentRoutineSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    319,
    322,
    "runPersonalAgentNowSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    325,
    329,
    "personalAgentRunResponseSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    333,
    339,
    "updatePersonalAgentRoutineSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    342,
    344,
    "personalAgentRunListSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    347,
    352,
    "personalAgentChatSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    355,
    357,
    "personalAgentChatResponseSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    360,
    367,
    "PERSONAL_AGENT_IMAGE_MAX_BYTES",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    375,
    382,
    "sendPersonalAgentChatMessageSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    385,
    389,
    "personalAgentChatPartSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    391,
    397,
    "personalAgentArtifactSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    424,
    424,
    "personalAgentDesktopViewSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    427,
    431,
    "personalAgentDesktopPageSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    434,
    440,
    "personalAgentDesktopActivitySchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    489,
    503,
    "personalAgentChatTurnSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    506,
    506,
    "personalAgentStandingChatSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    509,
    509,
    "personalAgentChatTurnResponseSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    519,
    535,
    "personalAgentChangeSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    538,
    538,
    "personalAgentRequestKindSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    541,
    542,
    "personalAgentRequestStatusSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    550,
    570,
    "personalAgentRequestSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    573,
    575,
    "personalAgentRequestListSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    584,
    585,
    "personalAgentRequestDecisionSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    588,
    590,
    "decidePersonalAgentRequestSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    593,
    602,
    "personalAgentToolSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    605,
    618,
    "personalAgentConnectionToolsSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    621,
    628,
    "personalAgentSkillSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    636,
    639,
    "personalAgentToolCatalogSchema",
  ],
  [
    "personal-agents.ts",
    "packages/types/src/den/personal-agents.ts",
    772,
    784,
    "personalAgentMemorySchema",
  ],
];

const indentOf = (line) => line.length - line.trimStart().length;

function dedent(lines) {
  const indent = Math.min(
    ...lines.filter((l) => l.trim() !== "").map(indentOf),
  );
  return lines.map((l) => l.slice(Number.isFinite(indent) ? indent : 0));
}

const same = (a, b) =>
  a.length === b.length && a.every((line, i) => line === b[i]);

/** Returns the copies that no longer match, each with a line diff against the closest block. */
export function drift(repo) {
  const found = [];
  for (const [ours, source, first, last, what] of COPIES) {
    const want = readFileSync(join(repo, source), "utf8")
      .split("\n")
      .slice(first - 1, last);
    const have = readFileSync(new URL(ours, OURS), "utf8").split("\n");
    const wanted = dedent(want);
    let best = { score: -1, block: [] };
    let matched = want.length === last - first + 1;
    if (matched) {
      matched = false;
      for (let i = 0; i + want.length <= have.length && !matched; i++) {
        const block = have.slice(i, i + want.length);
        if (same(dedent(block), wanted)) matched = true;
        const score = block.filter(
          (l, j) => l.trim() === want[j]?.trim(),
        ).length;
        if (score > best.score) best = { score, block };
      }
    }
    if (matched) continue;
    const diff = wanted.flatMap((line, j) => {
      const got = dedent(best.block)[j];
      return line === got ? [] : [`- ${line}`, `+ ${got ?? "<missing>"}`];
    });
    found.push({
      copy: `${ours} <- ${source}:${first}-${last} (${what})`,
      diff,
    });
  }
  return found;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const repo = process.argv[2];
  if (!repo) {
    console.error("usage: drift.mjs <openwork clone at the pinned commit>");
    process.exit(2);
  }
  const found = drift(repo);
  for (const { copy, diff } of found)
    console.log(`DRIFT ${copy}\n${diff.join("\n")}\n`);
  console.log(
    `${found.length} differences across ${COPIES.length} copied blocks (pinned ${PINNED})`,
  );
  process.exit(found.length === 0 ? 0 : 1);
}
