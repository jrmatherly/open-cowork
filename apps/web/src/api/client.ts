// Copied from AI-OS-MultiUser apps/web/src/api/client.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.

/** A refused request. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    // new code: the parsed error body, for a code that carries more fields
    readonly body: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

// new code: this server answers every error as { error: "<snake_code>", message? }.
type ErrorShape = { error?: unknown; message?: unknown };

/**
 * One request to this server, never retried: a retried import or save could
 * apply twice. A body given as a string is sent as JSON. The response is
 * returned unread when it is OK, for a caller that wants its bytes.
 */
export async function send(
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  // new code: the server refuses a non-GET without this header, body or not (415).
  const write = (init.method ?? "GET").toUpperCase() !== "GET";
  if (
    (write || typeof init.body === "string") &&
    !headers.has("content-type")
  ) {
    headers.set("content-type", "application/json");
  }
  const r = await fetch(path, { ...init, headers, credentials: "same-origin" });
  if (r.ok) return r;

  const body = parse(await r.text());
  const shape = (
    typeof body === "object" && body !== null ? body : {}
  ) as ErrorShape;
  // new code: read the flat { error, message } shape only.
  const code =
    typeof shape.error === "string" ? shape.error : `http_${r.status}`;
  const message =
    typeof shape.message === "string" ? shape.message : r.statusText;
  // new code: pass the parsed error body
  throw new ApiError(r.status, code, message, body);
}

function parse(text: string): unknown {
  try {
    return text === "" ? null : JSON.parse(text);
  } catch {
    return text;
  }
}

/** `send`, with the body parsed as JSON. */
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  return parse(await (await send(path, init)).text()) as T;
}

/** A JSON POST. */
export const post = <T>(path: string, data: unknown) =>
  api<T>(path, { method: "POST", body: JSON.stringify(data) });
