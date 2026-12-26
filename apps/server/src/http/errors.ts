// Copied from AI-OS-MultiUser apps/server/src/http/errors.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { isAPIError } from "better-auth/api";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";

// new code: the body shape is `{error, message?}`, not AI-OS's `{error: {code, message}}`.
export type ErrorBody = { error: string; message?: string } & Record<
  string,
  string | number
>;

/** An error whose code and message are fixed, so they may reach the client. */
export class HttpError extends Error {
  override name = "HttpError"; // new code: so a 500 log line names the class, not "Error".
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
    message?: string,
    // new code: fixed fields a client reads beside `error`, such as run-now's `status`.
    readonly fields: Record<string, string | number> = {},
  ) {
    super(message);
  }
}

// new code: `c.req.path` is decoded, so an encoded line break in it would start a forged log line.
export const loggedPath = (c: { req: { url: string } }): string =>
  new URL(c.req.url).pathname;

/** The JSON body, or 400 naming the fields that failed, never their values. */
export async function readBody<T>(
  c: { req: { json(): Promise<unknown> } },
  schema: z.ZodType<T>,
): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new HttpError(400, "invalid_request", "The body is not JSON");
  }
  const r = schema.safeParse(raw);
  if (r.success) return r.data;
  throw invalidInput(r.error);
}

/** 400 naming the fields that failed, never their values. */
function invalidInput(e: z.ZodError): HttpError {
  const fields = [...new Set(e.issues.map((i) => String(i.path[0] ?? "body")))];
  return new HttpError(
    400,
    "invalid_request",
    `The input is not valid: ${fields.join(", ")}`,
  );
}

export const INTERNAL: ErrorBody = { error: "internal_error" };

// new code: Better Auth's codes are UPPER_SNAKE; ours are lower_snake.
const lowerSnake = (s: string) =>
  s
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .toLowerCase();

/**
 * Only known errors pass their code and message on. Anything else, a database
 * error included, is 500 internal_error with no message.
 */
export function toErrorBody(e: unknown): [ContentfulStatusCode, ErrorBody] {
  if (e instanceof HttpError) {
    return [
      e.status,
      e.message === ""
        ? { ...e.fields, error: e.code }
        : { ...e.fields, error: e.code, message: e.message },
    ];
  }
  // new code: a route that calls schema.parse() itself answers as readBody does.
  if (e instanceof z.ZodError) return toErrorBody(invalidInput(e));
  // new code: Postgres refuses a NUL in any text. Nearly always it came from the request (path, query or body); upstream data with one answers 400 too, unlogged.
  if ((e as { code?: unknown } | null)?.code === "22021") {
    return [
      400,
      {
        error: "invalid_request",
        message: "The input contains a character that is not allowed",
      },
    ];
  }
  // new code: any Better Auth refusal passes on its status and code, never its message.
  if (isAPIError(e)) {
    const status = e.statusCode;
    if (status >= 400 && status < 500) {
      const code = e.body?.code ?? e.status;
      return [
        status as ContentfulStatusCode,
        { error: lowerSnake(String(code)) },
      ];
    }
  }
  return [500, INTERNAL];
}
