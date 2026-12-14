import { once } from "node:events";
import { type AddressInfo, createServer, type Socket } from "node:net";
import type { Db } from "@open-cowork/core";
import { afterEach, expect, test } from "vitest";
import { AuthBackoff } from "../models/auth-backoff.js";
import { encodeCommand, RespParser } from "./resp.js";
import { startUsageSubscriber } from "./subscriber.js";

const bulk = (s: string) => `$${Buffer.byteLength(s)}\r\n${s}\r\n`;

/** CPA's RESP port as far as the subscriber sees it: AUTH, then SUBSCRIBE usage, then pushed messages. */
async function fakeCpaResp(mode: "ok" | "refuse") {
  const commands: string[] = [];
  const sockets: Socket[] = [];
  let connections = 0;
  const server = createServer((sock) => {
    connections += 1;
    sockets.push(sock);
    let authed = false;
    const parser = new RespParser();
    sock.on("data", (chunk) => {
      for (const v of parser.push(chunk)) {
        const args = (v as Buffer[]).map((b) => b.toString());
        commands.push(args.join(" "));
        const cmd = args[0]?.toUpperCase();
        if (cmd !== "AUTH" && !authed)
          sock.write("-NOAUTH Authentication required.\r\n");
        else if (
          cmd === "AUTH" &&
          (mode === "refuse" || args[1] !== "test-mgmt")
        )
          sock.write("-ERR invalid management key\r\n");
        else if (cmd === "AUTH") {
          authed = true;
          sock.write("+OK\r\n");
        } else if (cmd === "SUBSCRIBE" && args[1] === "usage")
          sock.write(`*3\r\n${bulk("subscribe")}${bulk("usage")}:1\r\n`);
        else sock.write(`-ERR unknown command '${args[0]}'\r\n`);
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as AddressInfo).port,
    commands,
    connections: () => connections,
    push: (payload: string) => {
      for (const s of sockets)
        s.write(`*3\r\n${bulk("message")}${bulk("usage")}${bulk(payload)}`);
    },
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise<void>((r) => server.close(() => r()));
    },
  };
}

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++)
    await new Promise((r) => setTimeout(r, 5));
  expect(ok()).toBe(true);
};

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0)) await c();
});

test("resp round-trips commands and splits replies across chunks", () => {
  expect(encodeCommand(["AUTH", "k"]).toString()).toBe(
    "*2\r\n$4\r\nAUTH\r\n$1\r\nk\r\n",
  );
  const p = new RespParser();
  const raw = Buffer.from(
    `+OK\r\n-ERR no\r\n:3\r\n*3\r\n${bulk("message")}${bulk("usage")}${bulk('{"a":"x\r\ny"}')}`,
  );
  const out = [
    ...p.push(raw.subarray(0, 9)),
    ...p.push(raw.subarray(9, 30)),
    ...p.push(raw.subarray(30)),
  ];
  expect(out[0]).toBe("OK");
  expect(out[1]).toMatchObject({ error: "ERR no" });
  expect(out[2]).toBe(3);
  expect((out[3] as Buffer[]).map((b) => b.toString())).toEqual([
    "message",
    "usage",
    '{"a":"x\r\ny"}',
  ]);
});

test("the subscriber sends exactly AUTH then SUBSCRIBE and ingests each message", async () => {
  const cpa = await fakeCpaResp("ok");
  const got: string[] = [];
  const stop = startUsageSubscriber({
    host: "127.0.0.1",
    port: cpa.port,
    managementKey: "test-mgmt",
    db: {} as Db,
    log: () => {},
    now: Date.now,
    ingest: async (raw) => {
      got.push(raw);
      return "stored";
    },
  });
  cleanup.push(async () => {
    await stop();
    await cpa.close();
  });
  await until(() => cpa.commands.length === 2);
  await new Promise((r) => setTimeout(r, 20));
  expect(cpa.commands).toEqual(["AUTH test-mgmt", "SUBSCRIBE usage"]);
  cpa.push('{"refresh":true}');
  cpa.push('{"request_id":"r1"}');
  await until(() => got.length === 2);
  expect(got).toEqual(['{"refresh":true}', '{"request_id":"r1"}']);
});

test("an auth failure is not retried within 15 minutes", async () => {
  const cpa = await fakeCpaResp("refuse");
  let now = 0;
  const lines: string[] = [];
  const scheduled: { fn: () => void; ms: number }[] = [];
  const backoff = new AuthBackoff({
    now: () => now,
    log: (l) => lines.push(l),
  });
  const stop = startUsageSubscriber({
    host: "127.0.0.1",
    port: cpa.port,
    managementKey: "test-mgmt",
    db: {} as Db,
    log: (l) => lines.push(l),
    now: () => now,
    backoff,
    schedule: (fn, ms) => {
      scheduled.push({ fn, ms });
      return () => {};
    },
  });
  cleanup.push(async () => {
    await stop();
    await cpa.close();
  });
  await until(() => scheduled.length === 1);
  expect(cpa.connections()).toBe(1);
  expect(cpa.commands).toEqual(["AUTH test-mgmt"]);
  expect(scheduled[0]?.ms).toBe(15 * 60_000);
  expect(lines.some((l) => l.includes("cpa_auth_failed"))).toBe(true);
  expect(lines.join("\n")).not.toContain("test-mgmt");
  // Woken early, it still does not connect while the backoff holds.
  now += 14 * 60_000;
  scheduled[0]?.fn();
  await until(() => scheduled.length === 2);
  expect(cpa.connections()).toBe(1);
  now += 60_000;
  scheduled[1]?.fn();
  await until(() => cpa.connections() === 2);
});

test("a dropped connection reconnects with growing delays from 1 s", async () => {
  const cpa = await fakeCpaResp("ok");
  const delays: number[] = [];
  const pending: (() => void)[] = [];
  const stop = startUsageSubscriber({
    host: "127.0.0.1",
    port: cpa.port,
    managementKey: "test-mgmt",
    db: {} as Db,
    log: () => {},
    now: Date.now,
    ingest: async () => "stored",
    schedule: (fn, ms) => {
      delays.push(ms);
      pending.push(fn);
      return () => {};
    },
  });
  cleanup.push(async () => {
    await stop();
    await cpa.close();
  });
  await until(() => cpa.commands.length === 2);
  await cpa.close();
  await until(() => delays.length === 1);
  expect(delays[0]).toBe(1_000);
  pending.shift()?.();
  await until(() => delays.length === 2);
  expect(delays[1]).toBe(2_000);
});

async function subscribeWith(
  o: Partial<Parameters<typeof startUsageSubscriber>[0]>,
) {
  const cpa = await fakeCpaResp("ok");
  const stop = startUsageSubscriber({
    host: "127.0.0.1",
    port: cpa.port,
    managementKey: "test-mgmt",
    db: {} as Db,
    log: () => {},
    now: Date.now,
    ...o,
  });
  cleanup.push(async () => {
    await stop();
    await cpa.close();
  });
  await until(() => cpa.commands.length === 2);
  await new Promise((r) => setTimeout(r, 20));
  return { cpa, stop };
}

test("a record whose ingest fails twice is ingested on the third try", async () => {
  const lines: string[] = [];
  const slept: number[] = [];
  let tries = 0;
  const stored: string[] = [];
  const { cpa } = await subscribeWith({
    log: (l) => lines.push(l),
    sleep: async (ms) => {
      slept.push(ms);
    },
    ingest: async (raw) => {
      tries += 1;
      if (tries <= 2) throw new Error("db down");
      stored.push(raw);
      return "stored";
    },
  });
  cpa.push('{"request_id":"r1"}');
  await until(() => stored.length === 1);
  expect(stored).toEqual(['{"request_id":"r1"}']);
  expect(tries).toBe(3);
  expect(slept).toEqual([250, 1000]);
  expect(lines.filter((l) => l.startsWith("error: usage ingest"))).toEqual([
    "error: usage ingest Error",
    "error: usage ingest Error",
  ]);
});

test("a record that always fails is logged as dropped once", async () => {
  const lines: string[] = [];
  let tries = 0;
  const { cpa } = await subscribeWith({
    log: (l) => lines.push(l),
    retryDelays: [1, 2, 3],
    sleep: async () => {},
    ingest: async () => {
      tries += 1;
      throw new Error("db down");
    },
  });
  cpa.push('{"request_id":"r1"}');
  await until(() => lines.some((l) => l.includes("dropped")));
  await new Promise((r) => setTimeout(r, 20));
  expect(tries).toBe(4);
  expect(
    lines.filter((l) => /^error: usage ingest dropped/.test(l)),
  ).toHaveLength(1);
});

test("stop ends retries and logs the record as dropped", async () => {
  const lines: string[] = [];
  let tries = 0;
  const { cpa, stop } = await subscribeWith({
    log: (l) => lines.push(l),
    sleep: () => new Promise(() => {}),
    ingest: async () => {
      tries += 1;
      throw new Error("db down");
    },
  });
  cpa.push('{"request_id":"r1"}');
  await until(() => tries === 1);
  await stop();
  expect(tries).toBe(1);
  expect(
    lines.filter((l) => /^error: usage ingest dropped/.test(l)),
  ).toHaveLength(1);
});
