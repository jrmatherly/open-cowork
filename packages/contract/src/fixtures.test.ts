import { expect, test } from "vitest";
import {
  accepts,
  type Computer,
  type ComputerCommandAssignment,
  type ComputerPolicy,
  type ComputerSharingSettings,
  decide,
  fixtures,
  isServableMcpAppHtml,
  isSessionEnding,
  parseDenAuthDeepLink,
  queueExecutor,
  runIncomingAssignment,
  SESSION_ENDING_CODES,
} from "./index.js";

const listedProvider = () =>
  (fixtures["llm-providers"] as { llmProviders: object[] }).llmProviders[0];

const expectations: Record<string, (body: unknown) => boolean> = {
  "runtime-config": accepts.runtimeConfig,
  features: accepts.features,
  exchange: accepts.exchange,
  me: accepts.me,
  orgs: accepts.orgs,
  "device-code": accepts.deviceCode,
  "device-token": accepts.deviceToken,
  "desktop-config": accepts.desktopConfig,
  "mcp-token": accepts.mcpToken,
  "mcp-connections": accepts.mcpConnections,
  "mcp-connect-start": accepts.mcpConnectStart,
  "llm-providers": accepts.llmProviders,
  "llm-provider-connect": (body) =>
    accepts.llmProviderConnect(body, listedProvider()),
  "error-session": (body) => isSessionEnding(401, body),
  "inference-providers": accepts.gatewayProviders,
  "marketplace-capabilities": accepts.marketplaceCapabilities,
  "me-library": accepts.meLibrary,
  "device-share-options": accepts.deviceShareOptions,
  "remote-devices": accepts.remoteDevices,
  "gateway-usage-status": accepts.gatewayUsageStatus,
  "gateway-usage-reset-request": accepts.gatewayUsageResetRequest,
  "notification-list": accepts.notificationList,
  "cloud-chat-list": accepts.cloudChatList,
  "cloud-chat-composer": accepts.cloudChatComposer,
  "cloud-chat-runs": accepts.cloudChatRuns,
  "cloud-chat-live-reply": accepts.cloudChatLiveReply,
  "saved-app-detail": accepts.savedAppDetail,
};

test("every fixture file has an expectation", () => {
  expect(Object.keys(fixtures).sort()).toEqual(
    Object.keys(expectations).sort(),
  );
});

test.each(Object.entries(expectations))(
  "client accepts fixture %s",
  (name, fn) => expect(fn(fixtures[name])).toBe(true),
);

test("cloud_chat_composer_needs_build_then_plan", () => {
  const composer = { modelId: "gpt-x", agents: ["build", "plan"] };
  expect(accepts.cloudChatComposer(composer)).toBe(true);
  expect(
    accepts.cloudChatComposer({ ...composer, agents: ["plan", "build"] }),
  ).toBe(false);
  expect(accepts.cloudChatComposer({ ...composer, agents: ["build"] })).toBe(
    false,
  );
  expect(accepts.cloudChatComposer({ ...composer, models: [] })).toBe(false);
});

test("cloud_chat_runs_needs_conv_and_run_prefixes", () => {
  const body = fixtures["cloud-chat-runs"] as {
    conversation: object;
    runs: object[];
  };
  const conversation = (patch: object) => ({
    ...body,
    conversation: { ...body.conversation, ...patch },
  });
  expect(accepts.cloudChatRuns(body)).toBe(true);
  expect(accepts.cloudChatRuns(conversation({ id: "c1" }))).toBe(false);
  expect(accepts.cloudChatRuns(conversation({ projectId: "p" }))).toBe(false);
  expect(accepts.cloudChatRuns(conversation({ runtimeHome: "node" }))).toBe(
    false,
  );
  expect(
    accepts.cloudChatRuns({ ...body, runs: [{ ...body.runs[0], id: "r1" }] }),
  ).toBe(false);
});

test("cloud_chat_live_reply_is_strict", () => {
  const reply = { messageId: "msg_a", text: "t" };
  expect(accepts.cloudChatLiveReply({ cursor: "0", reply: null })).toBe(true);
  expect(accepts.cloudChatLiveReply({ cursor: "0", reply })).toBe(true);
  expect(
    accepts.cloudChatLiveReply({ cursor: "a".repeat(81), reply: null }),
  ).toBe(false);
  expect(
    accepts.cloudChatLiveReply({
      cursor: "0",
      reply: { ...reply, text: "x".repeat(32_769) },
    }),
  ).toBe(false);
  expect(
    accepts.cloudChatLiveReply({ cursor: "0", reply: null, extra: 1 }),
  ).toBe(false);
});

test("cloud_chat_list_needs_a_cursor_key", () => {
  expect(accepts.cloudChatList({ chats: [], nextCursor: null })).toBe(true);
  expect(accepts.cloudChatList({ chats: [] })).toBe(false);
});

test("cloud_chat_create_request_is_strict", () => {
  const sessionId = `ses_${"0123456789abcdef".repeat(2)}`;
  expect(accepts.cloudChatCreateRequest({ sessionId, title: "t" })).toBe(true);
  expect(
    accepts.cloudChatCreateRequest({ sessionId, title: "t", extra: 1 }),
  ).toBe(false);
  expect(
    accepts.cloudChatCreateRequest({
      sessionId: sessionId.toUpperCase().replace("SES_", "ses_"),
      title: "t",
    }),
  ).toBe(false);
});

test("notification_claim_needs_a_boolean", () => {
  expect(accepts.notificationClaim({ claimed: true })).toBe(true);
  expect(accepts.notificationClaim({})).toBe(false);
});

test("saved_app_list_accepts_an_empty_enabled_list", () => {
  expect(
    accepts.savedAppList({ enabled: true, sharingEnabled: false, items: [] }),
  ).toBe(true);
  expect(accepts.savedAppList({ items: [] })).toBe(false);
});

test("saved_app_detail_refuses_a_non_empty_csp", () => {
  const detail = fixtures["saved-app-detail"] as {
    revision: { csp: object };
    payload: { artifact: object };
  };
  expect(accepts.savedAppDetail(detail)).toBe(true);
  expect(
    accepts.savedAppDetail({
      ...detail,
      revision: {
        ...detail.revision,
        csp: { ...detail.revision.csp, connectDomains: ["https://x.test"] },
      },
    }),
  ).toBe(false);
  expect(
    accepts.savedAppDetail({
      ...detail,
      payload: {
        ...detail.payload,
        artifact: { ...detail.payload.artifact, rendererVersion: "x" },
      },
    }),
  ).toBe(false);
});

test("artifact_html_follows_the_client_rule", () => {
  for (const check of [accepts.artifactHtml, isServableMcpAppHtml]) {
    expect(check("<p>hi</p>")).toBe(true);
    expect(
      check("<!doctype html><html><head></head><body></body></html>"),
    ).toBe(true);
    expect(check("<script>1</script><html></html>")).toBe(false);
    expect(check("<html><p>x</p><head></head></html>")).toBe(false);
  }
});

test("desktopConfigFields refuses a non-boolean dashboardEnabled", () => {
  expect(accepts.desktopConfigFields({ dashboardEnabled: "yes" })).toBe(false);
  expect(accepts.desktopConfigFields({ dashboardEnabled: true })).toBe(true);
});

test("client rejects near-misses", () => {
  expect(accepts.me({ user: { id: "x" } })).toBe(false); // no email
  expect(accepts.meForDevice(fixtures.me, fixtures.orgs)).toBe(true);
  expect(
    accepts.meForDevice(
      { ...(fixtures.me as object), session: {} },
      fixtures.orgs,
    ),
  ).toBe(false);
  expect(
    accepts.meForDevice(fixtures.me, {
      ...(fixtures.orgs as object),
      activeOrgId: "other",
    }),
  ).toBe(false);
  expect(
    accepts.features({ features: { remoteDesktopDeviceLogin: "true" } }),
  ).toBe(false);
  expect(
    accepts.runtimeConfig({ denApiUrl: "ftp://cowork.example.test" }),
  ).toBe(false);
  expect(
    accepts.exchange({ ...(fixtures.exchange as object), token: "  " }),
  ).toBe(false);
  expect(
    accepts.orgs({ ...(fixtures.orgs as object), activeOrgId: null }),
  ).toBe(false);
  expect(accepts.orgs({ orgs: [], activeOrgId: "org_cowork" })).toBe(false);
  expect(accepts.deviceCode({ device_code: "x", user_code: "" })).toBe(false);
  expect(accepts.deviceToken({ access_token: "" })).toBe(false);
  expect(accepts.desktopConfig(null)).toBe(false);
});

test("mcp token needs token, expiresAt, organizationId and resource", () => {
  const token = {
    token: "ocw_m_x",
    expiresAt: "2026-12-08T00:00:00.000Z",
    organizationId: "org_cowork",
    resource: "https://cowork.example.test/mcp",
  };
  expect(accepts.mcpToken(token)).toBe(true);
  expect(accepts.mcpToken({ ...token, resource: undefined })).toBe(false);
});

test("session ends only on 401 with a termination code", () => {
  expect(isSessionEnding(401, { error: "token_revoked" })).toBe(true);
  expect(isSessionEnding(403, { error: "session_expired" })).toBe(false);
  expect(isSessionEnding(401, { error: "forbidden" })).toBe(false);
  expect(isSessionEnding(401, "session_expired")).toBe(false);
});

test("session-ending codes are the client's eight", () =>
  expect([...SESSION_ENDING_CODES].sort()).toEqual([
    "invalid_session",
    "invalid_token",
    "session_expired",
    "session_not_found",
    "session_revoked",
    "token_expired",
    "token_revoked",
    "unauthorized",
  ]));

test("deep link", () =>
  expect(
    parseDenAuthDeepLink(
      "openwork://den-auth?grant=g&denBaseUrl=https://cowork.example.test",
    ),
  ).toEqual({ grant: "g", denBaseUrl: "https://cowork.example.test" }));

test("deep link without a grant is rejected", () =>
  expect(
    parseDenAuthDeepLink(
      "openwork://den-auth?denBaseUrl=https://cowork.example.test",
    ),
  ).toBeNull());

test("mcp connections refuse an item the client would drop", () => {
  const good = fixtures["mcp-connections"] as { connections: object[] };
  expect(
    accepts.mcpConnections({
      connections: [...good.connections, { id: "x", name: "X" }],
    }),
  ).toBe(false);
  expect(accepts.mcpConnections({})).toBe(false);
  expect(accepts.mcpConnectStart({ status: "pending" })).toBe(false);
});

test("llm providers refuse what the desktop's sync would", () => {
  const list = fixtures["llm-providers"] as {
    llmProviders: Record<string, unknown>[];
  };
  const p = list.llmProviders[0] ?? {};
  expect(
    accepts.llmProviders({ llmProviders: [{ ...p, id: "ocw_llms" }] }),
  ).toBe(false);
  expect(
    accepts.llmProviders({
      llmProviders: [{ ...p, models: [{ id: "m", name: "m" }] }],
    }),
  ).toBe(false);
  // The app's parser drops a provider whose source it does not know; a dropped one counts as refused.
  expect(
    accepts.llmProviders({ llmProviders: [{ ...p, source: "cpa" }] }),
  ).toBe(false);
  expect(accepts.llmProviders({})).toBe(false);
  const connect = fixtures["llm-provider-connect"] as { llmProvider: object };
  expect(
    accepts.llmProviderConnect(
      { llmProvider: { ...connect.llmProvider, id: "lpr_other" } },
      p,
    ),
  ).toBe(false);
});

test("desktop settings reads refuse what the client would drop or reject", () => {
  for (const check of [
    accepts.gatewayProviders,
    accepts.marketplaceCapabilities,
    accepts.meLibrary,
    accepts.deviceShareOptions,
    accepts.remoteDevices,
    accepts.gatewayUsageStatus,
  ])
    expect(check({})).toBe(false);
  expect(accepts.gatewayProviders({ inferenceProviders: [{}] })).toBe(false);
  expect(accepts.marketplaceCapabilities({ items: [{}] })).toBe(false);
  expect(accepts.meLibrary({ items: [{}] })).toBe(false);
  expect(
    accepts.marketplaceCapabilities({
      items: [
        {
          configObjectId: "c",
          marketplaceId: null,
          objectType: "skill",
          pluginId: "p",
        },
      ],
    }),
  ).toBe(true);
  expect(
    accepts.meLibrary({ items: [{ type: "plugin", id: "p", name: "P" }] }),
  ).toBe(true);
});

test("usage status needs integer money and Z timestamps", () => {
  const status = fixtures["gateway-usage-status"] as {
    buckets: Record<string, unknown>[];
  };
  const withBucket = (patch: Record<string, unknown>) => ({
    ...status,
    buckets: [{ ...status.buckets[0], ...patch }],
  });
  expect(accepts.gatewayUsageStatus(withBucket({ usedMicroUsd: 1.5 }))).toBe(
    false,
  );
  expect(
    accepts.gatewayUsageStatus(
      withBucket({ resetAt: "2026-12-14T00:00:00+00:00" }),
    ),
  ).toBe(false);
});

test("reset_request_refuses_an_offset_time_and_a_fractional_amount", () => {
  const request = fixtures["gateway-usage-reset-request"] as object;
  const accepted = (patch: Record<string, unknown>) =>
    accepts.gatewayUsageResetRequest({ ...request, ...patch });
  expect(accepted({ createdAt: "2026-12-19T10:00:00+00:00" })).toBe(false);
  expect(accepted({ usedMicroUsd: 1.5 })).toBe(false);
  expect(accepted({ status: "declined" })).toBe(false);
});

const T = 1_765_900_000_000;
const automation = {
  id: "aut_1",
  organizationId: "org_cowork",
  ownerMemberId: "mem_1",
  name: "Daily digest",
  state: "active",
  currentRevisionId: "rev_1",
  nextDueAt: T,
  latestRunAt: null,
  needsAttentionReason: null,
  createdAt: T,
  updatedAt: T,
  archivedAt: null,
};
const revision = {
  id: "rev_1",
  automationId: "aut_1",
  version: 1,
  instructions: "Summarize yesterday's mail.",
  schedule: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
  model: { providerId: "lpr_1", modelId: "model-1" },
  maximumRuntimeMs: 600_000,
  digest: "0123456789abcdef",
  createdAt: T,
};
const failedRun = {
  id: "run_1",
  automationId: "aut_1",
  revisionId: "rev_1",
  trigger: "scheduled",
  scheduledFor: T,
  idempotencyKey: "aut_1:1",
  status: "failed",
  leaseOwner: null,
  leaseExpiresAt: null,
  heartbeatAt: null,
  attemptCount: 1,
  executionTarget: "cloud",
  executionThread: null,
  providerId: "lpr_1",
  modelId: "model-1",
  modelVariant: null,
  startedAt: T,
  finishedAt: T + 1_000,
  error: { code: "execution_failed", message: "Exit 1", retryable: false },
  resultSummary: null,
  usage: { inputTokens: null, outputTokens: null, costMicros: null },
  createdAt: T,
  updatedAt: T,
};
const listOf = (item: object) => ({ items: [item], nextCursor: null });

test("automation answers the client accepts", () => {
  expect(
    accepts.automationList(listOf({ automation, revision, latestRun: null })),
  ).toBe(true);
  expect(
    accepts.automationList(
      listOf({
        automation: { ...automation, state: "archived", archivedAt: T },
        revision,
        latestRun: null,
      }),
    ),
  ).toBe(true);
  expect(
    accepts.automationDetail({
      automation,
      revision: {
        ...revision,
        schedule: { kind: "interval", timezone: "UTC", everyHours: 3 },
      },
      latestRun: failedRun,
    }),
  ).toBe(true);
  expect(accepts.automationRun({ run: failedRun })).toBe(true);
  expect(accepts.automationRunList(listOf(failedRun))).toBe(true);
  expect(
    accepts.automationRunReceipt({
      run: failedRun,
      automation,
      revision,
      events: [],
    }),
  ).toBe(true);
  expect(
    accepts.automationRunners({
      items: [
        { kind: "cloud", available: true, runtime: null, cloudComputer: false },
      ],
    }),
  ).toBe(true);
  expect(
    accepts.automationSharing({ orgWide: false, memberIds: [], teamIds: [] }),
  ).toBe(true);
  expect(accepts.sharedAutomationList({ items: [], nextCursor: null })).toBe(
    true,
  );
});

test("automation answers the client refuses", () => {
  expect(
    accepts.automationList(
      listOf({
        automation,
        revision: { ...revision, schedule: { kind: "cron" } },
        latestRun: null,
      }),
    ),
  ).toBe(false);
  expect(
    accepts.automationRun({
      run: { ...failedRun, status: "deadline_exceeded" },
    }),
  ).toBe(false);
  expect(
    accepts.automationDetail({
      automation,
      revision: { ...revision, maximumRuntimeMs: 7_200_000 },
      latestRun: null,
    }),
  ).toBe(false);
  expect(
    accepts.automationRunners({
      items: [
        {
          kind: "cloud",
          available: true,
          runtime: "k8s",
          cloudComputer: false,
        },
      ],
    }),
  ).toBe(false);
  expect(
    accepts.automationRunList({ items: [failedRun], nextCursor: "c" }),
  ).toBe(false);
});

const ISO = "2026-12-15T09:00:00.000Z";
const agentDetail = {
  agent: {
    id: "agt_1",
    organizationId: "org_cowork",
    ownerMemberId: "mem_1",
    memberId: null,
    name: "Mail helper",
    state: "active",
    currentRevisionId: "rev_0123456789abcdef01234567",
    createdAt: ISO,
    updatedAt: ISO,
    archivedAt: null,
    pausedAt: null,
  },
  revision: {
    id: "rev_0123456789abcdef01234567",
    agentId: "agt_1",
    version: 1,
    brief: "Summarize my mail.",
    toolPolicy: { connections: {}, tools: {} },
    defaultExecutionTarget: "cloud",
    monthlyBudgetMicros: null,
    digest: "0123456789abcdef0123456789abcdef",
    createdAt: ISO,
  },
  routineCount: 1,
  role: "owner",
  owner: { memberId: "mem_1", name: "Ada" },
  sharedWith: [],
  routines: [
    {
      id: "aut_1",
      name: "Daily digest",
      state: "active",
      schedule: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
      nextDueAt: ISO,
      latestRun: {
        id: "run_1",
        status: "succeeded",
        createdAt: ISO,
        finishedAt: ISO,
      },
    },
  ],
  spend: {
    monthMicros: 0,
    unpricedTokens: 0,
    budgetMicros: null,
    ownerBudgetMicros: null,
    adminBudgetMicros: null,
    overBudget: false,
  },
  openRequestCount: 0,
  audience: { organization: false, autoAddOrganization: false, teams: [] },
  listed: true,
  canShare: false,
};
const runningTurn = {
  id: "trn_1",
  clientMessageId: "m1",
  message: "Hello",
  status: "running",
  reply: null,
  error: null,
  createdAt: ISO,
  finishedAt: null,
};
const toolPart = {
  type: "tool",
  id: "call_1",
  name: "agent_propose_routine",
  status: "completed",
  input: "{}",
  output: "Sent to the owner to approve.",
  error: null,
  truncated: false,
};
const succeededTurn = {
  ...runningTurn,
  id: "trn_0",
  clientMessageId: "m0",
  status: "succeeded",
  reply: "Done.",
  parts: [{ type: "text", text: "Done." }, toolPart],
  finishedAt: ISO,
};
const changeRequest = {
  id: "req_1",
  agentId: "agt_1",
  kind: "change",
  status: "pending",
  requestedBy: { memberId: "mem_1", name: "Mail helper" },
  requestedByCaller: false,
  runId: null,
  connectionId: null,
  connectionName: null,
  toolName: null,
  toolTitle: null,
  summary: "Add a daily digest",
  change: {
    newRoutine: {
      name: "Daily digest",
      instructions: "Summarize yesterday's mail.",
      schedule: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
    },
  },
  decidedBy: null,
  decidedAt: null,
  createdAt: ISO,
  canDecide: ["approve", "deny"],
};
const withoutKey = (body: Record<string, unknown>, key: string) =>
  Object.fromEntries(Object.entries(body).filter(([k]) => k !== key));

test("personal agent answers the client accepts", () => {
  expect(accepts.personalAgentDetail(agentDetail)).toBe(true);
  expect(
    accepts.personalAgentList({
      items: [agentDetail, { ...agentDetail, routines: [], routineCount: 0 }],
      nextCursor: null,
    }),
  ).toBe(true);
  expect(
    accepts.personalAgentChat({
      chat: {
        agentId: "agt_1",
        workspaceId: "ws_1",
        sessionId: "ses_1",
        updatedAt: ISO,
      },
    }),
  ).toBe(true);
  expect(
    accepts.personalAgentStandingChat({ turns: [succeededTurn, runningTurn] }),
  ).toBe(true);
  expect(accepts.personalAgentTurn({ turn: runningTurn })).toBe(true);
  const image = {
    id: `fl_${"a".repeat(32)}`,
    name: "a.png",
    mediaType: "image/png",
    size: 1,
  };
  expect(accepts.personalAgentImage(image)).toBe(true);
  expect(accepts.personalAgentImage({ ...image, id: "x" })).toBe(false);
  expect(
    accepts.personalAgentToolCatalog({ connections: [], skills: [] }),
  ).toBe(true);
  expect(
    accepts.personalAgentMemory({
      notes: "",
      version: 0,
      updatedAt: null,
      updatedBy: null,
      canEdit: false,
      routines: [],
    }),
  ).toBe(true);
  expect(accepts.personalAgentRequest(changeRequest)).toBe(true);
  expect(
    accepts.personalAgentRequestList({
      items: [
        changeRequest,
        {
          ...changeRequest,
          status: "approved",
          decidedBy: { memberId: "mem_1", name: "Ada" },
          decidedAt: ISO,
          canDecide: [],
        },
      ],
    }),
  ).toBe(true);
  expect(
    accepts.personalAgentRunResponse({
      run: failedRun,
      routine: { automation, revision, latestRun: failedRun },
      agentRevision: { id: "rev_0123456789abcdef01234567", version: 1 },
    }),
  ).toBe(true);
  expect(accepts.personalAgentRunList({ items: [] })).toBe(true);
  // The part schema is a plain z.object, so an extra key is stripped, not refused.
  expect(
    accepts.personalAgentTurn({
      turn: { ...succeededTurn, parts: [{ ...toolPart, startedAt: 1 }] },
    }),
  ).toBe(true);
  const epoch = new Date(0).toISOString();
  expect(
    accepts.personalAgentTurn({
      turn: { ...succeededTurn, createdAt: epoch, finishedAt: epoch },
    }),
  ).toBe(true);
  expect(
    accepts.personalAgentDetail({
      ...agentDetail,
      agent: { ...agentDetail.agent, createdAt: epoch },
    }),
  ).toBe(true);
});

test("a_share_list_with_an_owner_and_two_roles_is_accepted", () => {
  const manager = {
    memberId: "mem_2",
    name: "Grace",
    role: "manager",
    createdAt: ISO,
  };
  const collaborator = { ...manager, memberId: "mem_3", role: "collaborator" };
  const list = {
    owner: { memberId: "mem_1", name: "Ada" },
    items: [manager, collaborator],
  };
  expect(accepts.personalAgentShareList(list)).toBe(true);
  expect(
    accepts.personalAgentShareList({
      ...list,
      items: [manager, { ...collaborator, role: "viewer" }],
    }),
  ).toBe(false);
});

test("a_pending_change_needs_its_request", () => {
  expect(accepts.personalAgentPendingChange({ request: changeRequest })).toBe(
    true,
  );
  expect(accepts.personalAgentPendingChange({})).toBe(false);
});

test("the_org_directory_reads_our_members", () => {
  expect(
    accepts.orgDirectory({
      members: [{ id: "u1", user: { name: "Ada", email: "a@example.test" } }],
      teams: [],
    }),
  ).toBe(true);
  expect(accepts.orgDirectory({ members: [{ id: "u1" }] })).toBe(false);
  expect(accepts.orgDirectory({ members: [], teams: [] })).toBe(false);
});

test("personal agent answers the client refuses", () => {
  expect(accepts.personalAgentDetail(withoutKey(agentDetail, "routines"))).toBe(
    false,
  );
  expect(
    accepts.personalAgentList({
      items: [withoutKey(agentDetail, "spend")],
      nextCursor: null,
    }),
  ).toBe(false);
  expect(
    accepts.personalAgentTurn({
      turn: { ...runningTurn, status: "cancelled" },
    }),
  ).toBe(false);
  expect(
    accepts.personalAgentTurn({ turn: { ...runningTurn, createdAt: 0 } }),
  ).toBe(false);
  expect(
    accepts.personalAgentTurn({
      turn: {
        ...succeededTurn,
        parts: Array.from({ length: 201 }, () => ({ type: "text", text: "x" })),
      },
    }),
  ).toBe(false);
  expect(
    accepts.personalAgentTurn({
      turn: { ...runningTurn, createdAt: "2026-12-15T00:00:00.000+00:00" },
    }),
  ).toBe(false);
  expect(
    accepts.personalAgentRequest({ ...changeRequest, status: "open" }),
  ).toBe(false);
  expect(
    accepts.personalAgentDetail({
      ...agentDetail,
      agent: { ...agentDetail.agent, createdAt: "2026-12-15T09:00:00" },
    }),
  ).toBe(false);
  expect(
    accepts.personalAgentDetail({
      ...agentDetail,
      revision: { ...agentDetail.revision, toolPolicy: { connections: {} } },
    }),
  ).toBe(false);
  expect(
    accepts.personalAgentDetail({ ...agentDetail, request: changeRequest }),
  ).toBe(false);
  expect(
    accepts.automationDetail({
      automation,
      revision,
      latestRun: null,
      request: changeRequest,
    }),
  ).toBe(false);
});

const questionPending = {
  kind: "question",
  requestId: "frm_1",
  questions: [
    {
      header: "Pick one",
      question: "Which report?",
      options: [{ label: "Weekly", description: "Last seven days" }],
      multiple: false,
      custom: true,
    },
  ],
};
const changedThread = {
  ref: "ses_1",
  changed: true,
  version: "3",
  target: "cloud",
  state: "waiting",
  waitingFor: "question",
  title: "Weekly report",
  computerId: null,
  computerLabel: null,
  sessionId: "ses_1",
  workspaceId: null,
  messageCount: 2,
  preview: "Which report?",
  latestStep: null,
  error: null,
  observedAt: 1765843200000,
  pending: {
    kind: "question",
    requestId: "frm_1",
    question: "Which report?",
    options: ["Weekly"],
    multiple: false,
    custom: true,
    questionCount: 1,
  },
  pendingDetail: questionPending,
};
const message = (role: "user" | "assistant", text: string) => ({
  id: `msg_${role}`,
  role,
  createdAt: 1765843200000,
  text,
  truncated: false,
  toolCalls: [],
  error: null,
  parts: [{ type: "text", text }],
});
const readResult = {
  title: "Weekly report",
  status: "idle",
  waitingFor: null,
  lastError: null,
  messageCount: 2,
  from: "end",
  messages: [message("user", "Write it"), message("assistant", "Done")],
  nextCursor: null,
  pending: null,
  pendingItems: [],
};

test("remote-session answers the client accepts", () => {
  expect(
    accepts.remoteSessionStatusResult({
      threads: [changedThread, { ref: "ses_2", changed: false, version: "1" }],
      retryAfterMs: null,
    }),
  ).toBe(true);
  expect(accepts.remoteSessionReadResult(readResult)).toBe(true);
  expect(accepts.remoteSessionPending(questionPending)).toBe(true);
  for (const answer of [
    { kind: "question", requestId: "frm_1", answers: [["Weekly"]] },
    { kind: "permission", requestId: "per_1", decision: "once" },
    { kind: "permission", requestId: "per_1", decision: "reject" },
    { kind: "dismiss", requestId: "frm_1" },
  ])
    expect(accepts.remoteSessionAnswer({ sessionId: "ses_1", ...answer })).toBe(
      true,
    );
});

test("remote-session answers the client refuses", () => {
  expect(
    accepts.remoteSessionStatusResult({
      threads: [{ ...changedThread, version: 3 }],
      retryAfterMs: null,
    }),
  ).toBe(false);
  expect(
    accepts.remoteSessionReadResult({
      ...readResult,
      messages: [{ ...message("user", "Write it"), role: "system" }],
    }),
  ).toBe(false);
  expect(
    accepts.remoteSessionPending({ ...questionPending, questions: [] }),
  ).toBe(false);
  expect(
    accepts.remoteSessionAnswer({
      kind: "permission",
      requestId: "per_1",
      decision: "always",
    }),
  ).toBe(false);
});

const pluginAgent = {
  pluginId: "plg_orgagents",
  configObjectId: "cob_codereview",
  name: "code-review",
  pluginName: "Org agents",
  description: "",
  instructions: "Review.",
  mode: "all",
};

test("org agent indexes the client accepts", () => {
  expect(accepts.pluginAgentIndex({ agents: [pluginAgent] })).toBe(true);
  expect(accepts.pluginAgentIndex({ agents: [] })).toBe(true);
});

test.each([
  ["a hyphen in the object id", { configObjectId: "cob_code-review" }],
  ["an unknown mode", { mode: "helper" }],
  ["blank instructions", { instructions: "  " }],
])("org agent index refuses %s, which the client would drop", (_, change) => {
  expect(
    accepts.pluginAgentIndex({
      agents: [pluginAgent, { ...pluginAgent, ...change }],
    }),
  ).toBe(false);
});

test("org agent index refuses a body without an agents array", () => {
  expect(accepts.pluginAgentIndex({})).toBe(false);
});

const policy = { optIn: true, ceiling: "created" };
const command = {
  commandId: "ses_0123456789abcdef0123456789abcdef",
  kind: "remote_session_create",
  title: "Weekly summary",
  prompt: "Summarize the week.",
  model: { providerId: "lpr_ocw_llms", modelId: "model-1", variant: null },
  expiresAt: T,
  workspaceId: "ws_1",
};
const request = {
  requestId: "req_0123456789abcdef0123456789abcdef",
  kind: "remote_session_request",
  commandId: command.commandId,
  sessionId: "ses_local1",
  workspaceId: "ws_1",
  engine: null,
  expiresAt: T,
  action: "read",
  input: { from: "end", cursor: null, limit: 20 },
};
const runnerToken = (length: number) => ({
  token: "x".repeat(length),
  expiresAt: T,
  eventsPath: "/v1/automation-runners/events",
});
const workItems = (n: number) => ({
  items: Array.from({ length: n }, (_, i) => ({
    kind: "remote_session_create",
    commandId: `ses_${i}`,
  })),
  sessionAccess: policy,
});
const { variant: _variant, ...modelWithoutVariant } = command.model;
const runAssignment = {
  executionTarget: "desktop",
  runId: "drun_1",
  automationId: "aut_1",
  automationName: "Morning report",
  instructions: "Summarize the inbox.",
  model: { providerId: "lpr_ocw_llms", modelId: "sample", variant: null },
  timeoutMs: 3_600_000,
  leaseExpiresAt: T,
  attempt: 1,
};
const { timeoutMs: _timeoutMs, ...assignmentWithoutLimit } = runAssignment;
const heartbeat = {
  attempt: 1,
  leaseValid: true,
  cancelRequested: false,
  leaseExpiresAt: T,
};
const { cancelRequested: _cancelRequested, ...heartbeatWithoutCancel } =
  heartbeat;

test.each<[string, (body: unknown) => boolean, unknown, unknown]>([
  ["runnerToken", accepts.runnerToken, runnerToken(512), runnerToken(513)],
  ["runnerWork", accepts.runnerWork, workItems(35), workItems(36)],
  [
    "runnerInventoryAck",
    accepts.runnerInventoryAck,
    { ok: true, updatedAt: T },
    { ok: true },
  ],
  [
    "runnerSessionReportAck",
    accepts.runnerSessionReportAck,
    { ok: true, updatedAt: T, sessionAccess: policy },
    { ok: true, updatedAt: T },
  ],
  [
    "remoteSessionCommandClaim",
    accepts.remoteSessionCommandClaim,
    { assignment: command },
    { assignment: { ...command, model: modelWithoutVariant } },
  ],
  [
    "remoteSessionCommandAck",
    accepts.remoteSessionCommandAck,
    {
      command: {
        id: command.commandId,
        status: "failed",
        sessionId: null,
        workspaceId: null,
      },
    },
    { command: { id: command.commandId, status: "failed" } },
  ],
  [
    "remoteSessionProgressAck",
    accepts.remoteSessionProgressAck,
    { ok: true },
    {},
  ],
  [
    "remoteSessionRequestPending",
    accepts.remoteSessionRequestPending,
    { items: [{ kind: "remote_session_request", requestId: "req_1" }] },
    { items: [{ kind: "remote_session_create", commandId: "ses_1" }] },
  ],
  [
    "remoteSessionRequestClaim",
    accepts.remoteSessionRequestClaim,
    { assignment: request },
    { assignment: { ...request, title: "extra" } },
  ],
  [
    "remoteSessionRequestAck",
    accepts.remoteSessionRequestAck,
    { request: { id: "req_1", status: "done" } },
    { request: { id: "req_1", status: "queued" } },
  ],
  [
    "desktopRunClaim",
    accepts.desktopRunClaim,
    { assignment: runAssignment },
    { assignment: assignmentWithoutLimit },
  ],
  [
    "desktopRunHeartbeat",
    accepts.desktopRunHeartbeat,
    heartbeat,
    heartbeatWithoutCancel,
  ],
  [
    "runnerPresence",
    accepts.runnerPresence,
    { connected: false, lastSeenAt: null },
    { connected: false },
  ],
])("runner answer %s", (_name, accepted, good, bad) => {
  expect(accepted(good)).toBe(true);
  expect(accepted(bad)).toBe(false);
});

// zod drops a key it does not know, so only the desktop's own parser refuses one.
test("command_claim_refuses_an_extra_key", () => {
  expect(
    accepts.remoteSessionCommandClaim({
      assignment: { ...command, enginePolicy: { upgrade: true } },
    }),
  ).toBe(false);
});

const AT = "2026-12-29T10:00:00.000Z";
const device = {
  id: "mac-target",
  kind: "desktop",
  provider: "openwork_desktop",
  source: "desktop_app",
  platform: "darwin",
  label: "Studio Mac",
  access: "mine",
  availability: "online",
  state: "ready",
  statusDetail: null,
  lastSeenAt: AT,
  createdAt: AT,
  appVersion: "0.18.82",
  computerId: "install-placeholder",
  workbotChat: null,
  canRename: true,
  canRemove: true,
};
const { computerId: _computerId, ...deviceWithoutComputerId } = device;
const mac = (id: string, ownerMemberId = "member-1"): Computer => ({
  id,
  kind: "member_machine",
  provider: "openwork_desktop",
  label: id,
  ownerMemberId,
  availability: "online",
});
const source = mac("mac-source");
const target = mac("mac-target");
const scope = {
  surface: "sandbox" as const,
  folders: ["/Users/sample/project", "/Users/sample/notes"],
  writableFolders: ["/Users/sample/project"],
};
const listed = {
  ...target,
  state: "online",
  lastSeenAt: AT,
  access: { choice: "allow", folders: scope.folders },
  reach: { outcome: "allow", route: "checked", scope },
};
const assignment: ComputerCommandAssignment = {
  id: "command-1",
  source,
  action: { type: "shell", command: "pwd", cwd: "/Users/sample/project" },
  call: {
    tool: "shell",
    input: { command: "pwd", cwd: "/Users/sample/project" },
  },
  scope,
  expiresAt: "2999-01-01T00:00:00.000Z",
};
const binding = { computerId: null, revision: "none", label: null };

test.each<[string, (body: unknown) => boolean, unknown, unknown]>([
  [
    "remoteDevices",
    accepts.remoteDevices,
    { devices: [device] },
    { devices: [deviceWithoutComputerId] },
  ],
  [
    "remoteDevice",
    accepts.remoteDevice,
    { device },
    { device: { ...device, availability: "asleep" } },
  ],
  [
    "remoteDeviceDetail",
    accepts.remoteDeviceDetail,
    { device, events: [] },
    { device },
  ],
  [
    "remoteDeviceReport",
    accepts.remoteDeviceReport,
    { device, reportAfterSeconds: 300 },
    { device, reportAfterSeconds: 0 },
  ],
  [
    "remoteDeviceDisconnect",
    accepts.remoteDeviceDisconnect,
    { device, signedOut: true },
    { device },
  ],
  [
    "computerList",
    accepts.computerList,
    { computers: [listed] },
    { computers: [target] },
  ],
  [
    "computerSourceList",
    accepts.computerSourceList,
    { self: source, computers: [listed] },
    { computers: [listed] },
  ],
  [
    "computerExecution",
    accepts.computerExecution,
    { state: "running", id: "command-1", expiresAt: AT },
    { state: "running", id: "command-1" },
  ],
  [
    "computerCommandList",
    accepts.computerCommandList,
    { items: [{ id: "command-1", expiresAt: AT }] },
    { items: [{ id: "command-1" }] },
  ],
  [
    "computerCommandClaim",
    accepts.computerCommandClaim,
    { assignment },
    {
      assignment: {
        ...assignment,
        scope: { ...scope, writableFolders: ["/Users/sample/other"] },
      },
    },
  ],
  [
    "computerCommandComplete",
    accepts.computerCommandComplete,
    { command: { id: "command-1", status: "done" } },
    { command: { id: "command-1", status: "running" } },
  ],
  [
    "computerRunnerAccess",
    accepts.computerRunnerAccess,
    { organizationAllows: true, choice: null, grants: [] },
    { organizationAllows: true, choice: "ask", grants: [] },
  ],
  [
    "computerAccessReportOk",
    accepts.computerAccessReportOk,
    { ok: true },
    { ok: "true" },
  ],
  [
    "cloudChatComputers",
    accepts.cloudChatComputers,
    { computers: [] },
    { computers: [{ id: "mac-target", label: "Studio Mac" }] },
  ],
  [
    "cloudChatBinding",
    accepts.cloudChatBinding,
    { ...binding, folder: null },
    { ...binding, folder: null, revision: "" },
  ],
])("computers answer %s", (_name, accepted, good, bad) => {
  expect(accepted(good)).toBe(true);
  expect(accepted(bad)).toBe(false);
});

test("the_copied_decide_allows_a_same_owner_grant_and_refuses_the_rest", () => {
  const read = { type: "read" as const, path: "/Users/sample/notes/a.md" };
  const policy: ComputerPolicy = {
    organization: { allowed: true, requireSandboxOnPersonal: true },
    owner: { choice: "allow" },
    grants: [
      {
        source: { kind: "computer", id: source.id },
        targetId: target.id,
        scope,
      },
    ],
  };
  expect(decide(source, target, read, policy)).toEqual({
    outcome: "allow",
    route: "checked",
    scope,
  });
  const refusals = [
    decide(source, target, read, { ...policy, grants: [] }),
    decide(mac("mac-source", "member-2"), target, read, policy),
    decide(source, target, { ...read, path: "/Users/sample/other" }, policy),
    decide(source, target, { type: "write", path: read.path }, policy),
  ];
  expect(refusals.map((d) => d.outcome === "refuse" && d.code)).toEqual([
    "source_not_allowed",
    "not_owner",
    "folder_not_shared",
    "folder_read_only",
  ]);
});

test("run_incoming_assignment_refuses_a_scope_that_differs_from_the_settings", async () => {
  const settings: ComputerSharingSettings = {
    enabled: true,
    folders: [
      { path: "/Users/sample/project", access: "edit" },
      { path: "/Users/sample/notes", access: "read" },
    ],
    sources: [{ kind: "computer", id: source.id }],
  };
  const calls: unknown[] = [];
  const sandbox: Parameters<typeof runIncomingAssignment>[2] = {
    run: async (call) => {
      calls.push(call);
      return {
        content: [{ type: "text", text: "ran\n" }],
        metadata: { sandbox: true, truncated: false, exitCode: 0 },
      };
    },
  };
  const run = (folders: ComputerSharingSettings["folders"]) =>
    runIncomingAssignment(
      assignment,
      { ...settings, folders },
      sandbox,
      new AbortController().signal,
    );
  expect(
    await run([
      ...settings.folders,
      { path: "/Users/sample/extra", access: "read" },
    ]),
  ).toEqual({ status: "refused", code: "folder_not_shared", layer: "source" });
  expect(calls).toEqual([]);
  expect(await run(settings.folders)).toEqual({
    status: "done",
    exitCode: 0,
    output: "ran\n",
    truncated: false,
  });
  expect(calls).toEqual([assignment.call]);
});

test("queue_executor_follows_a_running_command_and_throws_an_offline_message", async () => {
  const request = {
    id: target.id,
    label: target.label,
    call: { tool: "read" as const, input: { path: "/Users/sample/notes/a" } },
    signal: new AbortController().signal,
  };
  const follow = async () => ({
    state: "done" as const,
    id: "command-1",
    exitCode: 0,
    output: "text",
    truncated: false,
  });
  const { expiresAt } = assignment;
  const done = await queueExecutor.run(request, {
    queue: {
      enqueue: async () => ({ state: "running", id: "command-1", expiresAt }),
      follow,
    },
  });
  expect(done.content).toEqual([{ type: "text", text: "text" }]);
  await expect(
    queueExecutor.run(request, {
      queue: {
        enqueue: async () => ({
          state: "offline",
          message: "Try again in a minute.",
          retryable: true,
          lastSeenAt: null,
        }),
        follow,
      },
    }),
  ).rejects.toThrow("Try again in a minute.");
});
