import { describe, expect, test } from "vitest";
import {
  ENDED,
  ENDED_JS,
  ENTER_FAILED,
  ENTER_JS,
  SHELL_SEED_JS,
  SLOW,
  WAIT_JS,
} from "./wait-page.js";

/** Runs WAIT_JS against fakes; `step()` fires the next pending timer and settles its promises. */
function run(
  answers: (() => Promise<Response>)[],
  opts: {
    state?: string;
    lastReload?: number;
    clock?: () => number;
    path?: string;
  } = {},
) {
  const note = {
    textContent: "",
    dataset: { state: opts.state ?? "starting" },
  };
  const timers: (() => unknown)[] = [];
  const store = new Map<string, string>();
  if (opts.lastReload !== undefined)
    store.set("cowork-wait-reload", String(opts.lastReload));
  const out = { reloads: 0, fetches: 0, note, store, replaced: [] as string[] };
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
    {
      pathname: opts.path ?? "/",
      reload: () => out.reloads++,
      replace: (u: string) => out.replaced.push(u),
    },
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

  test("ready on another path reloads it in place", async () => {
    for (const path of ["/session/abc", "/den-auth", "/dashboard"]) {
      const w = run([json({ state: "ready" })], { path });
      await w.step();
      expect([path, w.out.reloads, w.out.replaced]).toEqual([path, 1, []]);
    }
  });

  test("ready on the root or the enter page goes to enter", async () => {
    for (const path of ["/", "/_cowork/enter"]) {
      const w = run([json({ state: "ready" })], { path });
      await w.step();
      expect([path, w.out.replaced, w.out.reloads]).toEqual([
        path,
        ["/_cowork/enter"],
        0,
      ]);
    }
  });

  test("ready goes to enter; a failed fetch reloads", async () => {
    const ready = run([json({ state: "ready" })]);
    await ready.step();
    expect(ready.out.replaced).toEqual(["/_cowork/enter"]);
    expect(ready.out.reloads).toBe(0);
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

/** Runs ENTER_JS against fakes; resolves once the script has settled. */
async function enter(answer: () => Promise<Response>, reloadedBefore = false) {
  const note = { textContent: "" };
  const store = new Map<string, string>();
  if (reloadedBefore) store.set("cowork-enter-reload", "1");
  const out = {
    note,
    store,
    reloads: 0,
    replaced: [] as string[],
    calls: [] as [string, RequestInit][],
  };
  await new Function(
    "document",
    "fetch",
    "location",
    "sessionStorage",
    `return ${ENTER_JS.replace('"use strict";', "").trim()}`,
  )(
    { getElementById: () => note },
    (url: string, init: RequestInit) => {
      out.calls.push([url, init]);
      return answer();
    },
    {
      reload: () => out.reloads++,
      replace: (u: string) => out.replaced.push(u),
    },
    {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    },
  );
  return out;
}

const plain401 = () =>
  Promise.resolve(
    new Response("Unauthorized", {
      status: 401,
      headers: { "content-type": "text/plain" },
    }),
  );

describe("enter.js", () => {
  test("follows the grant url", async () => {
    const url = "/den-auth?grant=ocw_g_x&denBaseUrl=https%3A%2F%2Fws-a.test";
    const e = await enter(json({ url }), true);
    expect(e.calls).toEqual([
      ["/_cowork/grant", { method: "POST", credentials: "same-origin" }],
    ]);
    expect(e.replaced).toEqual([url]);
    expect(e.store.has("cowork-enter-reload")).toBe(false);
  });

  test("shows the error on failure", async () => {
    for (const answer of [
      json({ error: "unauthorized" }, 401),
      json({ error: "forbidden" }, 403),
      json({ url: "https://evil.example.test/" }),
      () => Promise.reject(new TypeError("blocked")),
    ]) {
      const e = await enter(answer);
      expect(e.note.textContent).toBe(ENTER_FAILED);
      expect(e.replaced).toEqual([]);
      expect(e.reloads).toBe(0);
    }
  });

  test("reloads once on a gateway 401", async () => {
    const first = await enter(plain401);
    expect(first.reloads).toBe(1);
    expect(first.note.textContent).toBe("");
    const second = await enter(plain401, true);
    expect(second.reloads).toBe(0);
    expect(second.note.textContent).toBe(ENTER_FAILED);
    expect(second.store.has("cowork-enter-reload")).toBe(false);
  });
});

describe("shell seed", () => {
  const CONFIG = "openwork.shell-config";
  const PROMO = "openwork.openworkModelsPromo.hidden";
  type Storage = {
    getItem(k: string): string | null;
    setItem(k: string, v: string): void;
  };
  const mapStorage = (store: Map<string, string>): Storage => ({
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => void store.set(k, v),
  });
  function seed(storage: Storage) {
    new Function("localStorage", SHELL_SEED_JS)(storage);
  }

  test("an empty store gets both buttons off and the promo dismissed", () => {
    const store = new Map<string, string>();
    seed(mapStorage(store));
    expect(JSON.parse(store.get(CONFIG) ?? "null")).toEqual({
      docsButton: false,
      feedbackButton: false,
    });
    expect(store.get(PROMO)).toBe("1");
  });

  test("an existing config keeps its other keys, cloudSignin included", () => {
    const store = new Map([
      [CONFIG, '{"cloudSignin":true,"theme":"dark","docsButton":true}'],
    ]);
    seed(mapStorage(store));
    expect(JSON.parse(store.get(CONFIG) ?? "null")).toEqual({
      cloudSignin: true,
      theme: "dark",
      docsButton: false,
      feedbackButton: false,
    });
  });

  test("malformed JSON is replaced", () => {
    const store = new Map([[CONFIG, "{"]]);
    seed(mapStorage(store));
    expect(JSON.parse(store.get(CONFIG) ?? "null")).toEqual({
      docsButton: false,
      feedbackButton: false,
    });
  });

  test("a store that throws does not throw out of the script", () => {
    const throwing: Storage = {
      getItem() {
        throw new Error("denied");
      },
      setItem() {
        throw new Error("denied");
      },
    };
    expect(() => seed(throwing)).not.toThrow();
  });

  test("the seed names no sign-in or analytics preference", () => {
    expect(SHELL_SEED_JS).not.toMatch(
      /cloudSignin|analyticsEnabled|identify|__OCW_ANALYTICS__/,
    );
  });
});

describe("ended sign-in notice", () => {
  const ORIGIN = "https://ws-x.example.test";
  /** Runs ENDED_JS on a fake page whose next answers are `answers`, one fetch each; returns the bars it shows after them. */
  async function page(
    ...answers: [status: number, type: string, url?: string][]
  ) {
    const bars: { role?: string; text: string; reload(): void }[] = [];
    let reloads = 0;
    const got: number[] = [];
    const element = () => {
      const el = {
        style: {},
        attrs: {} as Record<string, string>,
        textContent: "",
        children: [] as { onclick?: () => void }[],
        setAttribute: (k: string, v: string) => {
          el.attrs[k] = v;
        },
        append: (...c: { onclick?: () => void }[]) =>
          void el.children.push(...c),
        remove: () => {},
      };
      return el;
    };
    const body = {
      append: (el: ReturnType<typeof element>) => {
        const bar = {
          role: el.attrs.role,
          text: el.textContent,
          reload: () => el.children[0]?.onclick?.(),
        };
        bars.push(bar);
        el.remove = () => void bars.splice(bars.indexOf(bar), 1);
      },
    };
    const window = {
      fetch: async () => {
        const [status, type, url = `${ORIGIN}/x`] = answers.shift() ?? [];
        return {
          status,
          ok: status === 200,
          url,
          headers: new Headers({ "content-type": type ?? "" }),
        };
      },
    };
    const n = answers.length;
    new Function("window", "location", "document", ENDED_JS)(
      window,
      { origin: ORIGIN, reload: () => void reloads++ },
      { createElement: element, body },
    );
    for (let i = 0; i < n; i++)
      got.push((await window.fetch()).status as number);
    return { bars, got, reloads: () => reloads };
  }

  test("the gateway's plain 401 shows one notice that reloads", async () => {
    const p = await page(
      [200, "application/json"],
      [401, "text/plain"],
      [401, "text/plain"],
    );
    expect(p.got).toEqual([200, 401, 401]);
    expect(p.bars).toHaveLength(1);
    expect(p.bars[0]).toMatchObject({ role: "alert", text: ENDED });
    p.bars[0]?.reload();
    expect(p.reloads()).toBe(1);
  });

  test("the notice goes once the sign-in works again, and comes back if it ends again", async () => {
    const recovered = await page([401, "text/plain"], [200, "text/html"]);
    expect(recovered.bars).toEqual([]);
    const again = await page(
      [401, "text/plain"],
      [200, "text/html"],
      [401, "text/plain"],
    );
    expect(again.bars).toHaveLength(1);
  });

  test("an answer that says nothing about the sign-in leaves the notice", async () => {
    const p = await page(
      [401, "text/plain"],
      [200, "text/plain", "https://ph.example.test/ingest"],
      [503, "text/plain"],
    );
    expect(p.bars).toHaveLength(1);
  });

  test("the page's own requests and answers pass through unchanged", async () => {
    const calls: unknown[][] = [];
    const res = new Response("hi");
    const window = {
      fetch: async (...args: unknown[]) => {
        calls.push(args);
        return res;
      },
    };
    new Function("window", "location", "document", ENDED_JS)(
      window,
      { origin: ORIGIN },
      {},
    );
    const init = { method: "POST", body: "hi" };
    expect(await window.fetch("/session", init)).toBe(res);
    expect(calls).toEqual([["/session", init]]);
  });

  test("a 401 of the workspace, our server or another site shows nothing", async () => {
    const p = await page(
      [401, "application/json; charset=utf-8"],
      [401, "text/plain", "https://ph.example.test/ingest"],
      [403, "text/plain"],
    );
    expect(p.bars).toEqual([]);
  });
});
