import { testConfig as config } from "@open-cowork/core/testing";
import { expect, test } from "vitest";
import { ctxWith } from "../testing/identity.js";
import { clientIp, limitBucket } from "./client-ip.js";

test("clientIp takes the rightmost hop not in the trusted list", () => {
  expect(clientIp(ctxWith("9.9.9.9, 1.2.3.4"), config)).toBe("1.2.3.4");
  expect(
    clientIp(ctxWith("9.9.9.9, 1.2.3.4, 10.0.0.1"), {
      ...config,
      clientIpTrustedProxies: ["10.0.0.1"],
    }),
  ).toBe("1.2.3.4");
  expect(clientIp(ctxWith(undefined), config)).toBeUndefined();
});

test("clientIp has no key when every hop is trusted or the header is empty", () => {
  const trusted = { ...config, clientIpTrustedProxies: ["10.0.0.1"] };
  expect(clientIp(ctxWith("10.0.0.1"), trusted)).toBeUndefined();
  expect(clientIp(ctxWith(" , "), config)).toBeUndefined();
});

test("limitBucket keeps IPv4 whole and keys IPv6 by its /64", () => {
  expect(limitBucket("7.7.7.7")).toBe("7.7.7.7");
  expect(limitBucket("7.7.7.8")).toBe("7.7.7.8");
  expect(limitBucket("2001:db8:1:2::a")).toBe("2001:db8:1:2::/64");
  expect(limitBucket("2001:DB8:1:2:ffff:ffff:ffff:ffff")).toBe(
    "2001:db8:1:2::/64",
  );
  expect(limitBucket("2001:0db8:0001:0003::1")).toBe("2001:db8:1:3::/64");
  expect(limitBucket("::1")).toBe("0:0:0:0::/64");
  expect(limitBucket("64:ff9b::1.2.3.4")).toBe("64:ff9b:0:0::/64");
  expect(limitBucket("::ffff:1.2.3.4")).toBe("1.2.3.4");
});
