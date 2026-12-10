import { afterEach, expect, it, vi } from "vitest";
import { send } from "./client";

afterEach(() => vi.unstubAllGlobals());

it("send marks every non-GET request as JSON, body or not", async () => {
  const f = vi.fn(async () => new Response("{}"));
  vi.stubGlobal("fetch", f);
  await send("/x", { method: "DELETE" });
  await send("/x");
  const type = (i: number) =>
    new Headers(
      (f.mock.calls[i] as unknown as [string, RequestInit])[1].headers,
    ).get("content-type");
  expect(type(0)).toBe("application/json");
  expect(type(1)).toBeNull();
});
