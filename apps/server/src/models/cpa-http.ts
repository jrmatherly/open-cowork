import type { AuthBackoff } from "./auth-backoff.js";
import { UpstreamUnavailable } from "./errors.js";

export type CpaHttpOptions = {
  baseUrl: string;
  managementKey: string;
  fetch?: typeof fetch;
  now?: () => number;
  /** Per call; 2 s by default. */
  timeoutMs?: number;
  backoff?: AuthBackoff;
};

const TIMEOUT_MS = 2_000;

/**
 * One call to CPA. A management-key call counts 401/403 against the shared
 * backoff; a user-key call (`bearer`) never does. Network errors, timeouts and
 * 5xx are `UpstreamUnavailable`. Errors never carry a header, body or key.
 */
export async function cpaCall(
  o: CpaHttpOptions & { backoff: AuthBackoff },
  method: string,
  path: string,
  init: {
    body?: unknown;
    headers?: Record<string, string>;
    bearer?: string;
  } = {},
): Promise<Response> {
  const management = init.bearer === undefined;
  if (management) o.backoff.check();
  let res: Response;
  try {
    res = await (o.fetch ?? fetch)(new URL(path, o.baseUrl), {
      method,
      headers: {
        authorization: `Bearer ${init.bearer ?? o.managementKey}`,
        ...(init.body !== undefined && { "content-type": "application/json" }),
        ...init.headers,
      },
      ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
      signal: AbortSignal.timeout(o.timeoutMs ?? TIMEOUT_MS),
    });
  } catch {
    throw new UpstreamUnavailable();
  }
  if (management && (res.status === 401 || res.status === 403))
    throw o.backoff.failed();
  if (management && res.ok) o.backoff.succeeded();
  if (res.status >= 500) throw new UpstreamUnavailable();
  return res;
}

export async function cpaJson<T>(res: Response): Promise<T> {
  try {
    return (await res.json()) as T;
  } catch {
    throw new UpstreamUnavailable();
  }
}
