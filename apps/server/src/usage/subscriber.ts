import { connect, type Socket } from "node:net";
import { setTimeout as delayFor } from "node:timers/promises";
import type { Db } from "@open-cowork/core";
import { AuthBackoff } from "../models/auth-backoff.js";
import { CpaAuthFailed } from "../models/errors.js";
import { type IngestResult, ingestUsageRecord } from "./ingest.js";
import { encodeCommand, RespParser, type RespValue } from "./resp.js";

const AUTH_WAIT_MS = 15 * 60_000;
const FIRST_DELAY_MS = 1_000;
const MAX_DELAY_MS = 60_000;

export type UsageSubscriberOptions = {
  host: string;
  port: number;
  managementKey: string;
  db: Db;
  log: (line: string) => void;
  now: () => number;
  /** Shared with the HTTP clients: CPA bans an address for failures on either. */
  backoff?: AuthBackoff;
  /** Tests replace these. */
  ingest?: (raw: string) => Promise<IngestResult>;
  schedule?: (fn: () => void, ms: number) => () => void;
  /** Waits between ingest tries; a record gets `retryDelays.length + 1` tries. */
  retryDelays?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
};

const isError = (v: RespValue): v is { error: string } =>
  typeof v === "object" && v !== null && "error" in v;

function defaultSchedule(fn: () => void, ms: number): () => void {
  const t = setTimeout(fn, ms);
  t.unref();
  return () => clearTimeout(t);
}

/**
 * Subscribes to CPA's `usage` channel over its RESP port. It sends exactly
 * `AUTH <key>` and then `SUBSCRIBE usage`: CPA counts any command before AUTH
 * as a failed management key. A refused AUTH waits 15 minutes under the shared
 * backoff; any other drop reconnects after 1 s, doubling to 60 s. Records are
 * ingested one at a time, in order, each retried after 250 ms, 1 s and 4 s
 * before it is dropped. Returns a stop that waits for the record in hand and
 * drops it rather than wait out a retry.
 */
export function startUsageSubscriber(
  o: UsageSubscriberOptions,
): () => Promise<void> {
  const backoff = o.backoff ?? new AuthBackoff({ now: o.now, log: o.log });
  const ingest = o.ingest ?? ((raw: string) => ingestUsageRecord(o.db, raw));
  const schedule = o.schedule ?? defaultSchedule;
  const retryDelays = o.retryDelays ?? [250, 1000, 4000];
  const sleep =
    o.sleep ?? ((ms: number) => delayFor(ms, undefined, { ref: false }));
  let wake!: () => void;
  const stopSignal = new Promise<void>((r) => {
    wake = r;
  });
  let stopped = false;
  let sock: Socket | null = null;
  let cancel: () => void = () => {};
  let delay = FIRST_DELAY_MS;
  let chain: Promise<unknown> = Promise.resolve();

  const later = (ms: number) => {
    cancel = schedule(() => attempt(), ms);
  };

  // Ingest is idempotent on execution_id, so a retry never double-counts.
  async function ingestWithRetry(raw: string): Promise<void> {
    for (let i = 0; ; i++) {
      try {
        if ((await ingest(raw)) === "invalid")
          o.log("warn: usage record invalid");
        return;
      } catch (e) {
        o.log(`error: usage ingest ${e instanceof Error ? e.name : "unknown"}`);
      }
      const wait = retryDelays[i];
      if (wait === undefined) break;
      await Promise.race([sleep(wait), stopSignal]);
      if (stopped) break;
    }
    o.log("error: usage ingest dropped");
  }

  function attempt(): void {
    if (stopped) return;
    try {
      backoff.check();
    } catch (e) {
      if (!(e instanceof CpaAuthFailed)) throw e;
      later(AUTH_WAIT_MS);
      return;
    }
    const parser = new RespParser();
    let stage: "auth" | "subscribe" | "live" = "auth";
    let authFailed = false;
    const s = connect({ host: o.host, port: o.port });
    sock = s;
    // The client only reads, so a peer that vanished without FIN or RST is noticed only by TCP keepalive.
    s.setKeepAlive(true, 30_000);
    s.on("connect", () => s.write(encodeCommand(["AUTH", o.managementKey])));
    s.on("data", (chunk) => {
      let values: RespValue[];
      try {
        values = parser.push(chunk);
      } catch {
        s.destroy();
        return;
      }
      for (const v of values) {
        if (stage === "auth") {
          if (v === "OK") {
            backoff.succeeded();
            stage = "subscribe";
            s.write(encodeCommand(["SUBSCRIBE", "usage"]));
          } else {
            // CPA answers a wrong key with `-ERR <reason>`, and a banned address the same way.
            authFailed = true;
            backoff.failed();
            s.destroy();
            return;
          }
        } else if (stage === "subscribe") {
          if (isError(v)) {
            o.log("warn: usage subscribe refused");
            s.destroy();
            return;
          }
          stage = "live";
          delay = FIRST_DELAY_MS;
          o.log("usage: subscribed");
        } else if (
          Array.isArray(v) &&
          v.length === 3 &&
          Buffer.isBuffer(v[2])
        ) {
          const raw = v[2].toString("utf8");
          // shortcut: the queue is unbounded, so a long outage holds records in memory; cap it if usage volume grows.
          chain = chain.then(() => ingestWithRetry(raw));
        }
      }
    });
    s.on("error", () => {});
    s.on("close", () => {
      if (sock === s) sock = null;
      if (stopped) return;
      if (authFailed) {
        later(AUTH_WAIT_MS);
        return;
      }
      later(delay);
      delay = Math.min(delay * 2, MAX_DELAY_MS);
    });
  }

  attempt();
  return async () => {
    stopped = true;
    wake();
    cancel();
    sock?.destroy();
    await chain;
  };
}
