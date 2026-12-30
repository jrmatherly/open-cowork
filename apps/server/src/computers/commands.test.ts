import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { hold, wake } from "./commands.js";

const KEY = "command:x";
const isSet = (v: string | null) => v !== null;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("a_wake_during_the_read_is_not_missed", async () => {
  let value: string | null = null;
  const held = hold(
    KEY,
    20_000,
    async () => {
      const read = value;
      if (value === null) {
        value = "now";
        wake(KEY);
      }
      return read;
    },
    isSet,
  );
  // No timer has to run for it.
  expect(await held).toBe("now");
});

test("a_change_without_a_wake_is_found_within_5_s", async () => {
  let value: string | null = null;
  const held = hold(KEY, 20_000, async () => value, isSet);
  await vi.advanceTimersByTimeAsync(4_000);
  value = "later";
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await held).toBe("later");
});

test("a_hold_ends_on_time_and_leaves_no_listener_or_timer", async () => {
  const [on, off] = [
    vi.spyOn(EventEmitter.prototype, "on"),
    vi.spyOn(EventEmitter.prototype, "off"),
  ];
  const held = hold(KEY, 7_000, async () => null, isSet);
  const failing = hold(
    KEY,
    7_000,
    () => Promise.reject(new Error("read")),
    isSet,
  );
  await expect(failing).rejects.toThrow("read");
  await vi.advanceTimersByTimeAsync(7_000);
  expect(await held).toBeNull();
  const ours = (calls: unknown[][]) =>
    calls.filter(([key]) => key === KEY).length;
  expect(ours(on.mock.calls)).toBeGreaterThan(2);
  expect(ours(off.mock.calls)).toBe(ours(on.mock.calls));
  expect(vi.getTimerCount()).toBe(0);
});
