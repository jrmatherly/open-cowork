// Copied from different-ai/openwork apps/server/src/computers/incoming-runner.ts @ v0.18.82,
// apps/server/src/computers/sharing-settings.ts @ v0.18.82,
// apps/server/src/computers/executors/queue.ts @ v0.18.82,
// apps/server/src/computers/messages.ts @ v0.18.82,
// apps/server/src/computers/den.ts @ v0.18.84 (verbatim function bodies).
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// What a Mac checks before it runs a command, and how a source waits for one. The sandbox and the queue are parameters.
// Local stubs: SandboxToolError and SandboxToolResult (../sandbox-tool-host.js); IncomingSandboxUnavailable, PreviewTooLarge
// and createIncomingSandbox, its type only (./incoming-sandbox.js); ComputerSourceQueue, its type only (./den.js);
// ComputerExecutor without the fields only the virtual-computer executors read (./executors/index.js).
// biome-ignore-all lint/suspicious/noImplicitAnyLet: queueExecutor's `let outcome;` is the source's own line.
import type { ComputerSharingSettings } from "./computer-sharing.js";
import {
  CLOUD_CHAT_SOURCE_ID,
  COMPUTER_OUTPUT_MAX_BYTES,
  type ComputerCommandAssignment,
  type ComputerCommandCompleteRequest,
  type ComputerExecution,
  type ComputerRefusalCode,
  type ComputerToolCall,
  computerToolCallSchema,
} from "./computers.js";
import { computerActionForToolCall, insideSharedFolder, refusal } from "./computers-logic.js";

// new code: local stubs, with the source's names and shapes.
export class SandboxToolError extends Error {}
export class IncomingSandboxUnavailable extends Error {}
export class PreviewTooLarge extends Error {}
type SandboxToolResult = { content: { type: "text"; text: string }[]; metadata: { sandbox: true; truncated: boolean; exitCode?: number } };
declare function createIncomingSandbox(): {
  readPreview(path: string, folders: ComputerSharingSettings["folders"], signal: AbortSignal, workspaceKey: string): Promise<ArrayBuffer>;
  run(call: ComputerToolCall, folders: ComputerSharingSettings["folders"], signal: AbortSignal, workspaceKey?: string): Promise<SandboxToolResult>;
};
type ComputerSourceQueue = {
  enqueue(computerId: string, call: ComputerToolCall, signal: AbortSignal): Promise<ComputerExecution>;
  follow(id: string, signal: AbortSignal): Promise<ComputerExecution>;
};
interface ComputerExecutor {
  run(request: { id: string; label: string; call: ComputerToolCall; signal: AbortSignal }, deps: { queue?: ComputerSourceQueue | null }): Promise<SandboxToolResult>;
}

export const cloudWorkspace = "/shared";
export const conflictsWithCloudWorkspace = (path: string) => insideSharedFolder(path, [cloudWorkspace]);

export function incomingFolderGrant(folders: ComputerSharingSettings["folders"], cloudChat: boolean) {
  if (cloudChat && folders.some(({ path }) => conflictsWithCloudWorkspace(path))) return null;
  const shared = folders.map(({ path }) => path);
  const writable = folders.filter(({ access }) => access === "edit").map(({ path }) => path);
  return cloudChat
    ? { folders: [cloudWorkspace, ...shared], writableFolders: [cloudWorkspace, ...writable] }
    : { folders: shared, writableFolders: writable };
}

function failed(code: string, message: string): ComputerCommandCompleteRequest {
  return { status: "failed", error: { code, message: message.slice(0, 300) } };
}
function refused(code: ComputerRefusalCode): ComputerCommandCompleteRequest {
  return { status: "refused", code, layer: refusal(code, { label: "This computer" }).layer };
}
function samePaths(left: string[], right: string[], ordered: boolean) {
  return left.length === right.length && left.every((path, index) => ordered ? path === right[index] : right.includes(path));
}
function assignmentCall(assignment: ComputerCommandAssignment) {
  if (assignment.call) return assignment.call;
  if (assignment.action.type !== "shell") return;
  const { command, cwd, timeoutMs } = assignment.action;
  return computerToolCallSchema.safeParse({ tool: "shell", input: { command, cwd: cwd ?? assignment.scope.folders[0], timeoutMs } }).data;
}

type RunnerSettings = ComputerSharingSettings & { workspaceKey?: string };
type IncomingSandbox = Pick<ReturnType<typeof createIncomingSandbox>, "run"> & Partial<Pick<ReturnType<typeof createIncomingSandbox>, "readPreview">>;
export async function runIncomingAssignment(assignment: ComputerCommandAssignment, settings: RunnerSettings, sandbox: IncomingSandbox, signal: AbortSignal): Promise<ComputerCommandCompleteRequest | { status: "file"; bytes: ArrayBuffer }> {
  if (!settings.enabled) return refused("computer_not_allowed");
  const source = assignment.source;
  const cloudChat = source.id === CLOUD_CHAT_SOURCE_ID;
  const workspaceKey = cloudChat ? settings.workspaceKey : undefined;
  const sourceAllowed = cloudChat
    ? Boolean(workspaceKey) && source.kind === "cloud_sandbox" && source.provider === "other"
      && settings.sources.some(entry => entry.kind === "computer" && entry.id === CLOUD_CHAT_SOURCE_ID)
    : settings.sources.some(entry => entry.kind === "workbot" ? source.provider === "workbot" : entry.id === source.id);
  if (!sourceAllowed) return refused("source_not_allowed");
  const { folders, writableFolders = [] } = assignment.scope;
  const grant = incomingFolderGrant(settings.folders, cloudChat);
  if (!grant || !folders.length) return refused("folder_not_shared");
  const { folders: shared, writableFolders: editable } = grant;
  if (!samePaths(folders, shared, cloudChat)) return refused("folder_not_shared");
  if (!samePaths(writableFolders, editable, cloudChat)) return refused("folder_read_only");
  const remaining = Date.parse(assignment.expiresAt) - Date.now();
  if (remaining <= 0) return failed("request_expired", "The request expired before the sandbox could run it. Nothing ran.");
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(Math.min(remaining, 2_147_483_647))]);
  if (assignment.action.type === "read" && assignment.action.preview) {
    if (!workspaceKey || assignment.call || !sandbox.readPreview) return refused("source_not_allowed");
    const { path } = assignment.action;
    if (shared[0] !== "/shared" || !insideSharedFolder(path, ["/shared"])) return refused("folder_not_shared");
    try {
      deadline.throwIfAborted();
      const bytes = await sandbox.readPreview(path, settings.folders, deadline, workspaceKey);
      deadline.throwIfAborted();
      return { status: "file", bytes };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof PreviewTooLarge) return failed("file_too_large", "This file is too large to open here.");
      return failed("file_unreadable", "Couldn’t read this file from the selected Computer.");
    }
  }
  const call = assignmentCall(assignment);
  if (!call) return failed("unsupported_request", "This computer can't run that request. Nothing ran.");
  const action = computerActionForToolCall(call);
  const path = call.tool === "shell" ? call.input.cwd : call.input.path;
  if (!insideSharedFolder(path, shared)) return refused("folder_not_shared");
  if (action.type === "write" && !insideSharedFolder(path, editable)) return refused("folder_read_only");
  try {
    deadline.throwIfAborted();
    const result = workspaceKey ? await sandbox.run(call, settings.folders, deadline, workspaceKey) : await sandbox.run(call, settings.folders, deadline);
    const bytes = Buffer.from(result.content.map(part => part.text).join("\n"));
    const tooLong = bytes.length > COMPUTER_OUTPUT_MAX_BYTES;
    const output = tooLong ? new TextDecoder().decode(bytes.subarray(0, COMPUTER_OUTPUT_MAX_BYTES - 3)) : bytes.toString();
    return { status: "done", exitCode: result.metadata.exitCode ?? 0, output, truncated: result.metadata.truncated || tooLong };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof IncomingSandboxUnavailable) return failed("sandbox_unavailable", error.message.includes("Nothing ran.") ? error.message : `${error.message} Nothing ran.`);
    if ((call.tool === "write" || call.tool === "edit") && error instanceof Error && /read-only file system|\bEROFS\b/i.test(error.message)) {
      return failed("read_only", "That folder is shared read-only on this computer. Nothing was changed.");
    }
    if (error instanceof SandboxToolError) return failed("tool_failed", error.message);
    return failed("sandbox_operation_failed", "The sandbox couldn't finish the operation; check the file or folder before trying it again.");
  }
}

export const computersUnavailable = "OpenWork couldn't check access to your computers. Try again when connected.";
export const computersConnecting = "This computer hasn't finished connecting to your organization yet. Try again in a moment. Nothing ran.";
const computersOff = "Running work on other computers is turned off. Nothing ran.";
export class ComputerQueueOff extends Error {
  constructor() { super(computersOff); }
}
export class ComputerDenRequestError extends Error {
  readonly mayHaveQueued: boolean;
  constructor(mayHaveQueued: boolean) {
    super(computersUnavailable);
    this.mayHaveQueued = mayHaveQueued;
  }
}

export const computerUnreachable = (label: string) => `OpenWork couldn't reach ${label}. Nothing ran there.`;
export const computerSendOutcomeUnknown = (label: string) => `OpenWork lost contact while sending work to ${label}. It may still run there. Check that computer before running it again.`;

export function computerOutcomeUnknown(label: string, stopped: boolean) {
  const outcome = stopped
    ? `OpenWork stopped waiting for ${label}, but the operation may have partly run or already finished.`
    : `OpenWork doesn't know how the operation ended on ${label}. It may have finished.`;
  return `${outcome} Check the file or folder on that computer before running it again.`;
}

export const queueExecutor: ComputerExecutor = {
  async run({ id, label, call, signal }, { queue }) {
    if (!queue) throw new Error(computersConnecting);
    if (signal.aborted) throw new Error(computerUnreachable(label));
    let outcome;
    try {
      outcome = await queue.enqueue(id, call, signal);
    } catch (error) {
      if (error instanceof ComputerQueueOff) throw error;
      if (error instanceof ComputerDenRequestError && !error.mayHaveQueued) throw new Error(computerUnreachable(label));
      throw new Error(computerSendOutcomeUnknown(label));
    }
    if (outcome.state === "running") {
      const deadline = Date.parse(outcome.expiresAt) + 15_000;
      const commandId = outcome.id;
      try {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error();
        const wait = AbortSignal.any([signal, AbortSignal.timeout(Math.min(remaining, 2_147_483_647))]);
        while (outcome.state === "running") {
          wait.throwIfAborted();
          outcome = await queue.follow(commandId, wait);
        }
      } catch { throw new Error(computerOutcomeUnknown(label, signal.aborted)); }
    }
    if (outcome.state === "failed") throw new Error(outcome.error.message);
    if (outcome.state !== "done") throw new Error(outcome.message);
    return { content: [{ type: "text", text: outcome.output }], metadata: { sandbox: true, truncated: outcome.truncated, exitCode: outcome.exitCode } };
  },
};
