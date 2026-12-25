import { runInNewContext, Script } from "node:vm";
import { accepts } from "@open-cowork/contract";
import { expect, test, vi } from "vitest";
import { servedHtml } from "./shim.js";

const FRAGMENT = "<h1>Sales</h1><p>Up 4%</p>";
const WITH_HEAD =
  '<!doctype html><html lang="en"><head data-x="1"><title>S</title></head><body>B</body></html>';
const NO_HEAD = "<html><body><p>B</p></body></html>";

const firstScript = (page: string) =>
  /<script nonce=[0-9a-f]{64} >([\s\S]*?)<\/script>/.exec(page)?.[1] ?? "";

/** Runs the served page's shim with `window` as the global, as the frame would. */
function runShim(page: string) {
  const parent = { postMessage: vi.fn() };
  let handler: ((e: unknown) => void) | undefined;
  const observe = vi.fn();
  const window: Record<string, unknown> = {
    parent,
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      if (type === "message") handler = fn;
    },
    document: { documentElement: { scrollWidth: 800, scrollHeight: 2000 } },
    ResizeObserver: class {
      observe = observe;
    },
  };
  window.window = window;
  runInNewContext(firstScript(page), window);
  const posted = () => parent.postMessage.mock.calls.map((c) => c[0]);
  return {
    window,
    parent,
    posted,
    observe,
    send: (e: unknown) => handler?.(e),
  };
}

const PREFIX =
  /^<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="script-src 'nonce-([0-9a-f]{64})'"><script nonce=\1 >/;
const nonceOf = (page: string) => PREFIX.exec(page)?.[1];

test("every_page_goes_inside_a_fixed_head_and_body", () => {
  for (const html of [FRAGMENT, WITH_HEAD, NO_HEAD]) {
    const page = servedHtml(html, null);
    expect(page, html).toMatch(PREFIX);
    expect(page.endsWith(`</script></head><body>${html}</body></html>`)).toBe(
      true,
    );
  }
});

test("the_page_allows_only_scripts_with_its_nonce", () => {
  const page = servedHtml(
    '<script>1</script><SCRIPT type="module">2</SCRIPT><script/type=module>3</script><script\n>4</script><script\t>5</script><script\f>6</script><script\r>7</script><scripts>8</scripts>',
    null,
  );
  const tag = `<script nonce=${nonceOf(page)} `;
  expect(page).toContain(
    `<body>${tag}>1</script>${tag} type="module">2</SCRIPT>${tag}/type=module>3</script>${tag}\n>4</script>${tag}\t>5</script>${tag}\f>6</script>${tag}\r>7</script><scripts>8</scripts></body>`,
  );
});

test("a_script_tag_in_a_string_of_the_page_does_not_break_it", () => {
  const page = servedHtml('<script>const t = "<script >";</script>', null);
  const own = page.slice(page.indexOf("<body>"));
  expect(firstScript(own)).toContain("const t =");
  expect(() => new Script(firstScript(own))).not.toThrow();
});

test("the_same_page_and_data_serve_the_same_string", () => {
  const page = servedHtml(FRAGMENT, '{"a":1}');
  expect(servedHtml(FRAGMENT, '{"a":1}')).toBe(page);
  const others = [
    servedHtml(FRAGMENT, '{"a":2}'),
    servedHtml(NO_HEAD, '{"a":1}'),
  ];
  expect(new Set([page, ...others].map(nonceOf)).size).toBe(3);
});

test("live_results_reach_the_page_and_change_its_nonce", () => {
  const live = { results: [{ t: "</script><b>__DATA__ $&\u2028" }] };
  const page = servedHtml(FRAGMENT, '{"a":1}', JSON.stringify(live));
  expect(page).not.toContain("</script><b>");
  expect(page).not.toContain("\u2028");
  const { window } = runShim(page);
  expect(window.openworkLive).toEqual(live);
  expect(window.openworkData).toEqual({ a: 1 });
  expect(servedHtml(FRAGMENT, '{"a":1}', JSON.stringify(live))).toBe(page);
  const pages = [
    page,
    servedHtml(FRAGMENT, '{"a":1}', '{"results":[]}'),
    servedHtml(FRAGMENT, '{"a":1}', "null"),
    servedHtml(FRAGMENT, '{"a":1}'),
  ];
  expect(new Set(pages.map(nonceOf)).size).toBe(4);
  expect(runShim(pages[3] ?? "").window).not.toHaveProperty("openworkLive");
});

test("every_served_page_passes_the_client_check", () => {
  for (const html of [FRAGMENT, WITH_HEAD, NO_HEAD]) {
    expect(accepts.artifactHtml(servedHtml(html, null))).toBe(true);
  }
});

test("data_cannot_close_the_script", () => {
  const data = { t: "</script><script>alert(1)</script>\u2028" };
  const page = servedHtml(FRAGMENT, JSON.stringify(data));
  expect(page).not.toContain("</script><script>alert");
  expect(page).not.toContain("\u2028");
  expect(runShim(page).window.openworkData).toEqual(data);
});

test("the_data_keeps_a___proto___key", () => {
  // An object literal would lose the key here too.
  const data = JSON.parse('{"__proto__":{"x":1},"a":"</script>\\u2028$&"}');
  const got = runShim(servedHtml("<p>x</p>", JSON.stringify(data))).window
    .openworkData as object;
  expect(Object.hasOwn(got, "__proto__")).toBe(true);
  expect(Object.getOwnPropertyDescriptor(got, "__proto__")?.value).toEqual({
    x: 1,
  });
  expect(Object.getOwnPropertyDescriptor(got, "a")?.value).toBe(
    "</script>\u2028$&",
  );
});

test("data_with_replacement_patterns_comes_back_unchanged", () => {
  const text = "$&|$'|$`|$$|$1";
  const data = { p: text };
  const html = `<html><head></head><body>${text}</body></html>`;
  const page = servedHtml(html, JSON.stringify(data));
  expect(runShim(page).window.openworkData).toEqual(data);
  expect(page.endsWith(`</script></head><body>${html}</body></html>`)).toBe(
    true,
  );
  expect(accepts.artifactHtml(page)).toBe(true);
});

test("the_shim_completes_the_handshake", () => {
  const shim = runShim(servedHtml(FRAGMENT, null));
  expect(shim.window.openworkData).toBeNull();
  expect(shim.posted()).toEqual([
    {
      jsonrpc: "2.0",
      id: 1,
      method: "ui/initialize",
      params: {
        protocolVersion: "2026-01-26",
        appInfo: { name: "open-cowork-artifact", version: "1" },
        appCapabilities: {},
      },
    },
  ]);
  shim.send({ source: {}, data: { jsonrpc: "2.0", id: 1, result: {} } });
  expect(shim.posted()).toHaveLength(1);
  shim.send({
    source: shim.parent,
    data: { jsonrpc: "2.0", id: 1, result: {} },
  });
  expect(shim.posted().slice(1)).toEqual([
    { jsonrpc: "2.0", method: "ui/notifications/initialized" },
    {
      jsonrpc: "2.0",
      method: "ui/notifications/size-changed",
      params: { width: 800, height: 2000 },
    },
  ]);
  expect(shim.observe).toHaveBeenCalled();
});

test("the_shim_answers_a_parent_request_after_the_handshake", () => {
  const shim = runShim(servedHtml(FRAGMENT, null));
  const reply = { jsonrpc: "2.0", id: 1, result: {} };
  shim.send({ source: shim.parent, data: reply });
  const before = shim.posted().length;
  shim.send({
    source: shim.parent,
    data: { jsonrpc: "2.0", id: 7, method: "ui/anything" },
  });
  expect(shim.posted().slice(before)).toEqual([
    { jsonrpc: "2.0", id: 7, result: {} },
  ]);
});

test("the_shim_ignores_messages_without_jsonrpc_2_0", () => {
  const shim = runShim(servedHtml(FRAGMENT, null));
  shim.send({ source: shim.parent, data: { id: 1, result: {} } });
  expect(shim.posted()).toHaveLength(1);
});
