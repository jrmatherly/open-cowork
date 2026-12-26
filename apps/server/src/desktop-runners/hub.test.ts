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
  runnerHub.close("b");
  expect(closeA).toHaveBeenCalledOnce();
  expect(closeB).toHaveBeenCalledOnce();
  expect(wake).not.toHaveBeenCalled();
});

// Last: a stopped hub stays stopped.
test("a_stop_ends_what_is_open_and_what_opens_after_it", async () => {
  const [open, late] = [vi.fn(), vi.fn()];
  runnerHub.subscribe("a", () => {}, open);
  const waiting = runnerHub.waitFor("a", "r1", 1_000);
  runnerHub.stop();
  // Its token was being checked as the server stopped.
  runnerHub.subscribe("a", () => {}, late);
  expect(open).toHaveBeenCalledOnce();
  expect(late).toHaveBeenCalledOnce();
  expect([await waiting, await runnerHub.waitFor("a", "r2", 1_000)]).toEqual([
    "stopping",
    "stopping",
  ]);
});
