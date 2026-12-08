import { testConfig as config } from "@open-cowork/core/testing";
import { expect, test } from "vitest";
import { ctxWith } from "../testing/identity.js";
import { clientIp } from "./client-ip.js";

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
