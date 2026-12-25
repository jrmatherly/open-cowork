// Copied from different-ai/openwork packages/remote-sessions/src/protocol.ts @ v0.18.82 (verbatim function bodies).
// Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs, which checks them against the source.
// Only the parsers of the two assignments a desktop claims are copied. Local stubs, all from ./types.ts:
// Engine, Model, AnswerInput, Command, Request, SessionRunnerError.

// new code: local stubs; the contract only needs to know that the client threw.
type Engine = "v1" | "v2"
type Model = { providerId: string; modelId: string; variant?: string | null }
type AnswerInput = Record<string, unknown>
type Command = Record<string, unknown>
type Request = Record<string, unknown>
class SessionRunnerError extends Error {
  constructor(_code: string, message: string) { super(message) }
}

function invalid(): never { throw new SessionRunnerError("invalid_data", "Invalid remote-session protocol or journal data.") }
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
export function object(value: unknown): Record<string, unknown> { if (!isObject(value)) return invalid(); return value }
function keys(value: Record<string, unknown>, names: string[]): void {
  if (Object.keys(value).some(key => !names.includes(key))) invalid()
}
function rawText(value: unknown, max: number, min = 1): string {
  if (typeof value !== "string" || value.length < min || value.length > max) return invalid()
  return value
}
export function text(value: unknown, max: number, min = 1): string {
  if (typeof value !== "string") return invalid()
  return rawText(min > 0 ? value.trim() : value, max, min)
}
export function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) return invalid()
  return value
}
export function boolean(value: unknown): boolean { if (typeof value !== "boolean") return invalid(); return value }
function nullable<T>(value: unknown, parse: (value: unknown) => T): T | null { return value === null ? null : parse(value) }
export function array<T>(value: unknown, max: number, parse: (value: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > max) return invalid()
  return value.map(parse)
}
function engine(value: unknown): Engine { if (value !== "v1" && value !== "v2") return invalid(); return value }
function direction(value: unknown): "start" | "end" { if (value !== "start" && value !== "end") return invalid(); return value }
function messageId(value: unknown): string {
  const id = rawText(value, 160)
  if (!/^msg_[a-zA-Z0-9]+$/.test(id)) return invalid()
  return id
}
function model(value: unknown): Model {
  const v = object(value); keys(v, ["providerId", "modelId", "variant"])
  return {
    providerId: text(v.providerId, 160), modelId: text(v.modelId, 160),
    ...(v.variant === undefined ? {} : { variant: nullable(v.variant, value => text(value, 60)) }),
  }
}
export const PENDING_QUESTIONS_MAX = 10
export const PENDING_OPTIONS_MAX = 50
export function parseAnswerInput(value: unknown): AnswerInput {
  const v = object(value)
  if (v.kind === "question") {
    keys(v, ["kind", "requestId", "answers"])
    const answers = array(v.answers, PENDING_QUESTIONS_MAX, value => array(value, PENDING_OPTIONS_MAX, value => text(value, 2000)))
    if (answers.length === 0) return invalid()
    return { kind: "question", requestId: text(v.requestId, 240), answers }
  }
  if (v.kind === "dismiss") {
    keys(v, ["kind", "requestId"])
    return { kind: "dismiss", requestId: text(v.requestId, 240) }
  }
  if (v.kind !== "permission") return invalid()
  keys(v, ["kind", "requestId", "decision"])
  if (v.decision !== "once" && v.decision !== "reject") return invalid()
  return { kind: "permission", requestId: text(v.requestId, 240), decision: v.decision }
}
export function parseCommand(value: unknown): Command {
  const v = object(value)
  if (v.kind === "remote_session_attach") {
    keys(v, ["commandId", "kind", "title", "prompt", "model", "expiresAt", "workspaceId", "sessionId"])
    if (v.prompt !== null || v.model !== null) return invalid()
    return {
      commandId: text(v.commandId, 160), kind: "remote_session_attach", title: text(v.title, 120), prompt: null, model: null,
      expiresAt: integer(v.expiresAt), workspaceId: text(v.workspaceId, 240), sessionId: text(v.sessionId, 240),
    }
  }
  keys(v, ["commandId", "kind", "title", "prompt", "model", "expiresAt", "workspaceId"])
  if (v.kind !== "remote_session_create") return invalid()
  const m = nullable(v.model, model)
  if (m !== null && m.variant === undefined) return invalid()
  return {
    commandId: text(v.commandId, 160), kind: "remote_session_create", title: text(v.title, 120),
    prompt: nullable(v.prompt, value => rawText(value, 100_000)),
    model: m === null ? null : { providerId: m.providerId, modelId: m.modelId, variant: m.variant ?? null },
    expiresAt: integer(v.expiresAt),
    ...(v.workspaceId === undefined ? {} : { workspaceId: nullable(v.workspaceId, value => text(value, 240)) }),
  }
}
export function parseRequest(value: unknown): Request {
  const v = object(value)
  keys(v, ["requestId", "kind", "commandId", "sessionId", "workspaceId", "engine", "expiresAt", "action", "input"])
  if (v.kind !== "remote_session_request") return invalid()
  const base: Omit<Request, "action" | "input"> = {
    requestId: text(v.requestId, 160), kind: "remote_session_request",
    commandId: text(v.commandId, 160), sessionId: text(v.sessionId, 240), workspaceId: text(v.workspaceId, 240),
    engine: nullable(v.engine, engine), expiresAt: integer(v.expiresAt),
  }
  const input = object(v.input)
  if (v.action === "read") {
    keys(input, ["from", "cursor", "limit"])
    return { ...base, action: "read", input: { from: direction(input.from),
      cursor: nullable(input.cursor, value => text(value, 160)), limit: integer(input.limit, 1, 100) } }
  }
  if (v.action === "send") {
    keys(input, ["prompt", "messageId", "model"])
    return { ...base, action: "send", input: { prompt: rawText(input.prompt, 100_000),
      messageId: nullable(input.messageId, messageId), model: nullable(input.model, model) } }
  }
  if (v.action === "answer") return { ...base, action: "answer", input: parseAnswerInput(input) }
  if (v.action !== "stop") return invalid()
  keys(input, ["messageId"])
  return { ...base, action: "stop", input: { messageId: nullable(input.messageId, value => text(value, 160)) } }
}
