import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { tryWithUserLock, withUserLock } from "./lock.js";

const settled = () => new Promise((r) => setImmediate(r));

test("tryWithUserLock runs only when no call for the user is queued or running", async () => {
  const user = randomUUID();
  let release = () => {};
  const held = withUserLock(
    user,
    () => new Promise<void>((r) => (release = r)),
  );
  expect(tryWithUserLock(user, async () => "ran")).toBeNull();
  // Another user's lock is free.
  expect(await tryWithUserLock(randomUUID(), async () => "ran")).toBe("ran");
  release();
  await held;
  // The chain clears a few microtasks after the call settles.
  await settled();
  const run = tryWithUserLock(user, async () => "ran");
  // Its own call holds the lock until it settles.
  expect(tryWithUserLock(user, async () => "again")).toBeNull();
  expect(await run).toBe("ran");
  await settled();
  expect(await tryWithUserLock(user, async () => "again")).toBe("again");
});
