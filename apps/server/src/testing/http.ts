import { testConfig } from "@open-cowork/core/testing/config";
import type { Hono } from "hono";
import type { AppEnv } from "../deps.js";

export type RequestInit = {
  /** Defaults to the publicUrl host. */
  host?: string;
  bearer?: string;
  body?: unknown;
  /** Sent URL-encoded, as an HTML form posts. */
  form?: Record<string, string>;
  cookie?: string;
  headers?: Record<string, string>;
  /** Hono bindings, as the `ws-` host dispatch sets them. */
  env?: AppEnv["Bindings"];
  /** Aborts as a client that hangs up does. */
  signal?: AbortSignal;
};

/**
 * One request through `app`. A request with no bearer sends the host's own
 * Origin, as a browser does; `headers` can replace it.
 */
export function request(
  app: Hono<AppEnv>,
  method: string,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const base = new URL(testConfig.publicUrl);
  const host = init.host ?? base.host;
  const origin = `${base.protocol}//${host}`;
  const headers: Record<string, string> = {};
  if (init.bearer === undefined) headers.origin = origin;
  else headers.authorization = `Bearer ${init.bearer}`;
  if (init.cookie !== undefined) headers.cookie = init.cookie;
  if (init.form !== undefined) {
    headers["content-type"] = "application/x-www-form-urlencoded";
  } else if (
    init.body !== undefined ||
    !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase())
  ) {
    // A bodiless write too, as the portal's client sends it: /api/admin/* refuses any other type.
    headers["content-type"] = "application/json";
  }
  const body =
    init.form !== undefined
      ? new URLSearchParams(init.form).toString()
      : init.body === undefined
        ? undefined
        : JSON.stringify(init.body);
  // As every HTTP client sends it; an in-process Request has none.
  if (body !== undefined)
    headers["content-length"] = String(Buffer.byteLength(body));
  Object.assign(headers, init.headers);
  return Promise.resolve(
    app.request(
      `${origin}${path}`,
      {
        method,
        headers,
        signal: init.signal,
        ...(body !== undefined && { body }),
      },
      init.env,
    ),
  );
}
