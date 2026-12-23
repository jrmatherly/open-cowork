import type { Context, MiddlewareHandler } from "hono";
import type { AppEnv } from "../deps.js";
import { HttpError } from "./errors.js";

/** Room for a form or a small JSON call. */
export const SMALL_BODY_MAX = 64 * 1024;
/** What a refusal still reads, as much as a sized body may have. */
const DRAIN_MAX = 8 * 1024 * 1024;

/** Whether the request has a body whose size it does not state. */
export const isUnsized = (c: Context<AppEnv>) => {
  const h = c.req.raw.headers;
  return (
    c.req.raw.body !== null &&
    (!h.has("content-length") || h.has("transfer-encoding"))
  );
};

export const lengthRequired = () =>
  new HttpError(
    411,
    "length_required",
    "Send the request with a Content-Length",
  );

/**
 * bodyLimit would hold up to its whole limit before sign-in. This holds `SMALL_BODY_MAX`; past that it keeps nothing, but
 * reads on before it refuses, because an answer to an unread upload resets the connection for some clients (`drainBody`).
 */
export const unsizedLimit: MiddlewareHandler<AppEnv> = async (c, next) => {
  const reader = c.req.raw.body?.getReader();
  if (reader === undefined) return next();
  const held = new Uint8Array(SMALL_BODY_MAX);
  let size = 0;
  while (size <= DRAIN_MAX) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length <= SMALL_BODY_MAX) held.set(value, size);
    size += value.length;
  }
  if (size > SMALL_BODY_MAX) throw lengthRequired();
  c.req.raw = new Request(c.req.raw, { body: held.subarray(0, size) });
  await next();
};
