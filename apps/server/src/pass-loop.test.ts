import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { startPassLoop } from "./pass-loop.js";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

test("passes never overlap, a throw is logged, and stop ends the loop", async () => {
  let release = () => {};
  const pass = vi
    .fn<() => Promise<void>>()
    .mockImplementationOnce(
      () =>
        new Promise((r) => {
          release = r;
        }),
    )
    .mockRejectedValueOnce(new TypeError("boom"))
    .mockResolvedValue(undefined);
  const log: string[] = [];
  const stop = startPassLoop(pass, 3_000, "remote-sessions", (l) =>
    log.push(l),
  );

  await vi.advanceTimersByTimeAsync(9_000);
  expect(pass).toHaveBeenCalledTimes(1);
  release();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(pass).toHaveBeenCalledTimes(2);
  expect(log).toEqual(["error: remote-sessions pass TypeError"]);

  stop();
  await vi.advanceTimersByTimeAsync(9_000);
  expect(pass).toHaveBeenCalledTimes(2);
});
