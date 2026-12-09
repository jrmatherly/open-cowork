import { AuthBackoff } from "./auth-backoff.js";
import { type CpaHttpOptions, cpaCall, cpaJson } from "./cpa-http.js";
import { UpstreamUnavailable } from "./errors.js";
import type { CpaKeysPort } from "./llm-keys.js";

const KEYS_PATH = "/v8/management/config/access/api-keys";
const WRITE_ATTEMPTS = 3;
const LIVE_ATTEMPTS = 10;
const LIVE_EVERY_MS = 300;

/** CPA's client-key list (`access.api-keys`) and its `/v1/models`. */
export class CpaClient implements CpaKeysPort {
  private readonly o: CpaHttpOptions & { backoff: AuthBackoff };
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(o: CpaHttpOptions & { sleep?: (ms: number) => Promise<void> }) {
    this.o = {
      ...o,
      backoff:
        o.backoff ?? new AuthBackoff({ now: o.now ?? Date.now, log: () => {} }),
    };
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private async read(): Promise<{ keys: string[]; etag: string | null }> {
    const res = await cpaCall(this.o, "GET", KEYS_PATH);
    if (!res.ok) throw new UpstreamUnavailable();
    const keys = await cpaJson<unknown>(res);
    if (!Array.isArray(keys) || !keys.every((k) => typeof k === "string"))
      throw new UpstreamUnavailable();
    return { keys, etag: res.headers.get("etag") };
  }

  /** Read, change, write under If-Match; another writer's save (412/409) means read again. Keys of other writers survive. */
  private async change(
    edit: (keys: string[]) => string[] | null,
  ): Promise<void> {
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
      const { keys, etag } = await this.read();
      const next = edit(keys);
      if (next === null) return;
      const res = await cpaCall(this.o, "PUT", KEYS_PATH, {
        body: next,
        ...(etag !== null && { headers: { "if-match": etag } }),
      });
      if (res.ok) return;
      if (res.status !== 412 && res.status !== 409)
        throw new UpstreamUnavailable();
    }
    throw new UpstreamUnavailable();
  }

  addKeys(add: string[]): Promise<void> {
    return this.change((keys) => {
      const missing = add.filter((k) => !keys.includes(k));
      return missing.length === 0 ? null : [...keys, ...missing];
    });
  }

  removeKeys(remove: string[]): Promise<void> {
    return this.change((keys) => {
      const kept = keys.filter((k) => !remove.includes(k));
      return kept.length === keys.length ? null : kept;
    });
  }

  async listKeys(): Promise<string[]> {
    return (await this.read()).keys;
  }

  /**
   * A management read shows a key before CPA's asynchronous reload lets it in,
   * so this asks `/v1/models` with the key itself. A 401 is about that key, not
   * the management key, so it never touches the backoff.
   */
  async waitForKey(key: string): Promise<boolean> {
    for (let attempt = 0; attempt < LIVE_ATTEMPTS; attempt++) {
      if (attempt > 0) await this.sleep(LIVE_EVERY_MS);
      const res = await cpaCall(this.o, "GET", "/v1/models", { bearer: key });
      if (res.ok) return true;
      if (res.status !== 401) throw new UpstreamUnavailable();
    }
    return false;
  }

  /** The catalog as `key` sees it; not billed, since it names no model. */
  async listModels(key: string): Promise<string[]> {
    const res = await cpaCall(this.o, "GET", "/v1/models", { bearer: key });
    if (!res.ok) throw new UpstreamUnavailable();
    const body = await cpaJson<{ data?: { id?: unknown }[] }>(res);
    return (body.data ?? [])
      .map((m) => m.id)
      .filter((id): id is string => typeof id === "string");
  }
}
