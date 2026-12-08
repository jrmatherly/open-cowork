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
