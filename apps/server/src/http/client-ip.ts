import { BlockList, isIP } from "node:net";
import type { Config } from "@open-cowork/core";
import type { Context } from "hono";

const family = (ip: string) => (isIP(ip) === 6 ? "ipv6" : "ipv4");

// Built once per config's proxy list, not on every request.
const built = new WeakMap<string[], BlockList>();

function trustedList(entries: string[]): BlockList {
  const cached = built.get(entries);
  if (cached !== undefined) return cached;
  const list = new BlockList();
  for (const entry of entries) {
    const [ip = "", bits] = entry.split("/");
    if (bits === undefined) list.addAddress(ip, family(ip));
    else list.addSubnet(ip, Number(bits), family(ip));
  }
  built.set(entries, list);
  return list;
}

/**
 * The rightmost hop in `config.clientIpHeader` that is not a trusted proxy,
 * which suits a gateway that appends. Undefined without the header, or when
 * that hop is not an address: everything left of it is the client's own claim.
 */
export function clientIp(c: Context, config: Config): string | undefined {
  const header = c.req.header(config.clientIpHeader);
  if (header === undefined) return undefined;
  const trusted = trustedList(config.clientIpTrustedProxies);
  const hops = header
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h !== "");
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = hops[i] as string;
    if (isIP(hop) === 0) return undefined;
    if (!trusted.check(hop, family(hop))) return hop;
  }
  return undefined;
}

/**
 * The rate-limit bucket for an address: IPv4 whole, IPv6 by its /64, as
 * Better Auth keys its own limiter. One site usually holds a whole /64.
 */
export function limitBucket(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  let s = (ip.split("%")[0] as string).toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (mapped?.[1] !== undefined) return mapped[1];
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (dotted !== null) {
    const [a, b, c, d] = dotted.slice(1).map(Number) as number[];
    const hex = (hi = 0, lo = 0) => ((hi << 8) | lo).toString(16);
    s = `${s.slice(0, dotted.index)}${hex(a, b)}:${hex(c, d)}`;
  }
  const [head = "", tail] = s.split("::");
  const h = head === "" ? [] : head.split(":");
  const t = tail === undefined || tail === "" ? [] : tail.split(":");
  const groups =
    tail === undefined
      ? h
      : [...h, ...Array<string>(8 - h.length - t.length).fill("0"), ...t];
  const prefix = groups
    .slice(0, 4)
    .map((g) => Number.parseInt(g, 16).toString(16));
  return `${prefix.join(":")}::/64`;
}
