import { expect, test, vi } from "vitest";
import { runnerHub } from "./hub.js";

test("a_wake_reaches_only_that_runners_subscribers", () => {
  const [a, a2, b] = [vi.fn(), vi.fn(), vi.fn()];
  const offA = runnerHub.subscribe("a", a, () => {});
  const offA2 = runnerHub.subscribe("a", a2, () => {});
  const offB = runnerHub.subscribe("b", b, () => {});
  runnerHub.notify("a");
  offA();
  runnerHub.notify("a");
  runnerHub.notify("nobody");
  expect([a, a2, b].map((f) => f.mock.calls.length)).toEqual([1, 2, 0]);
  offA2();
  offB();
});

test("close_ends_each_subscription_once", () => {
  const [wake, closeA, closeB] = [vi.fn(), vi.fn(), vi.fn()];
  // A stream unsubscribes as it closes.
  const off = runnerHub.subscribe("a", wake, () => {
    off();
    closeA();
  });
  runnerHub.subscribe("b", wake, closeB);
  runnerHub.close("a");
  runnerHub.close("a");
  runnerHub.notify("a");
  runnerHub.closeAll();
  runnerHub.closeAll();
  expect(closeA).toHaveBeenCalledOnce();
  expect(closeB).toHaveBeenCalledOnce();
  expect(wake).not.toHaveBeenCalled();
});
