import { describe, expect, test } from "vitest";
import { SLOW, WAIT_JS } from "./wait-page.js";

/** Runs WAIT_JS against fakes; `step()` fires the next pending timer and settles its promises. */
function run(
  answers: (() => Promise<Response>)[],
  opts: { state?: string; lastReload?: number; clock?: () => number } = {},
) {
  const note = {
    textContent: "",
    dataset: { state: opts.state ?? "starting" },
  };
  const timers: (() => unknown)[] = [];
  const store = new Map<string, string>();
  if (opts.lastReload !== undefined)
    store.set("cowork-wait-reload", String(opts.lastReload));
  const out = { reloads: 0, fetches: 0, note, store };
  const now = opts.clock ?? (() => 1_000_000);
  new Function(
    "document",
    "fetch",
    "location",
    "setTimeout",
    "sessionStorage",
    "Date",
    WAIT_JS,
  )(
    { getElementById: () => note },
    () => answers[out.fetches++]?.() ?? new Promise(() => {}),
    { reload: () => out.reloads++ },
    (fn: () => unknown) => timers.push(fn),
    {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    },
    { now },
  );
  return {
    out,
    pending: () => timers.length,
    async step() {
      await timers.shift()?.();
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}

const json =
  (body: unknown, status = 200) =>
  () =>
    Promise.resolve(Response.json(body, { status }));

describe("wait.js", () => {
  test("keeps polling through one or two error bodies, then shows the slow text", async () => {
    const err = json({ error: "internal" }, 500);
    const w = run([err, err, json({ state: "starting" }), err, err, err]);
    for (let i = 0; i < 3; i++) await w.step();
    expect(w.out.note.textContent).toBe("");
    expect(w.pending()).toBe(1);
    for (let i = 0; i < 3; i++) await w.step();
    expect(w.out.note.textContent).toBe(SLOW);
    expect(w.pending()).toBe(0);
  });

  test("stops with the slow text when the workspace is suspended", async () => {
    const w = run([json({ state: "suspended" })]);
    await w.step();
    expect(w.out.note.textContent).toBe(SLOW);
    expect(w.pending()).toBe(0);
    expect(w.out.reloads).toBe(0);
  });

  test("reloads on ready and on a failed fetch", async () => {
    const ready = run([json({ state: "ready" })]);
    await ready.step();
    expect(ready.out.reloads).toBe(1);
    const failed = run([() => Promise.reject(new TypeError("blocked"))]);
    await failed.step();
    expect(failed.out.reloads).toBe(1);
    expect(failed.out.store.get("cowork-wait-reload")).toBe("1000000");
  });

  test("a failed fetch within 10 s of the last one shows the slow text instead of reloading again", async () => {
    const w = run([() => Promise.reject(new TypeError("blocked"))], {
      lastReload: 995_000,
    });
    await w.step();
    expect(w.out.reloads).toBe(0);
    expect(w.out.note.textContent).toBe(SLOW);
  });

  test("shows the slow text after 180 s of starting and keeps polling", async () => {
    let now = 0;
    const answers = Array.from({ length: 3 }, () =>
      json({ state: "starting" }),
    );
    const w = run(answers, { clock: () => now });
    await w.step();
    now = 179_000;
    await w.step();
    expect(w.out.note.textContent).toBe("");
    now = 181_000;
    await w.step();
    expect(w.out.note.textContent).toBe(SLOW);
    expect(w.pending()).toBe(1);
  });

  test("the full page reloads after a minute and does not poll", async () => {
    const w = run([], { state: "full" });
    await w.step();
    expect(w.out.reloads).toBe(1);
    expect(w.out.fetches).toBe(0);
  });
});
