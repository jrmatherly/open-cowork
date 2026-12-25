import { secureMcpAppHtml } from "@open-cowork/contract";
import { parse } from "parse5";
import { expect, test } from "vitest";
import { servedHtml } from "./shim.js";

type Node = {
  nodeName: string;
  attrs?: { name: string; value: string }[];
  childNodes?: Node[];
  value?: string;
};

const csp = {
  connectDomains: [],
  resourceDomains: [],
  frameDomains: [],
  baseUriDomains: [],
};
const DATA = '{"k":"</script><head>\u2028$&"}';

// Pages that put the desktop's CSP meta outside head when served under their own tags.
const ADVERSARIAL = [
  "<p>hi</p>",
  '<head a=">">',
  "<html x='>'><head></head></html>",
  `<head a='"' b=">">`,
  '<head x"=">',
  '<head a=b"c>',
  "<html><head a=x' b='></head><body></body></html>",
  "<html><head\u00a0a=b></head><body></body></html>",
  "<html\u00a0lang=en><head></head><body></body></html>",
  ...["\u00a0", "\v", "\u2028", "\u3000", "\ufeff"].flatMap((ws) => [
    `${ws}<html><head></head><body></body></html>`,
    `<html>${ws}<head></head><body></body></html>`,
  ]),
  "<script>",
  "<script><!--<script>",
  "<textarea>",
  "<!--",
  "<!-- </head>",
  "<plaintext>",
  "</head>",
  "</html><head>",
  "<frameset>",
  "<table><head>",
  "<template></head>",
  "<svg><style></head>",
  "\u0000",
  "a\u0000b",
  '<meta http-equiv=Content-Security-Policy content="script-src *">',
];

const BOOTSTRAP = "<script>/*sandbox bootstrap*/</script>";
// The desktop sandbox's srcdoc (MIT apps/server/src/mcp-app-sandbox.ts @ v0.18.81).
const sandboxed = (html: string) => {
  const doctype = html.match(/^\s*<!doctype\s+html\s*>/i)?.[0] || "";
  return doctype + BOOTSTRAP + html.slice(doctype.length);
};
const secured = (page: string) =>
  secureMcpAppHtml({ html: servedHtml(page, DATA), csp });
const parsed = (page: string) => parse(secured(page)) as Node;
const child = (n: Node | undefined, name: string) =>
  n?.childNodes?.find((c) => c.nodeName === name);
const attr = (n: Node | undefined, name: string) =>
  n?.attrs?.find((a) => a.name === name)?.value;
const scriptText = (n: Node | undefined) => n?.childNodes?.[0]?.value ?? "";

test("the_csp_metas_then_the_shim_open_head_for_every_page", () => {
  for (const page of ADVERSARIAL) {
    const head = child(child(parsed(page), "html"), "head");
    const [meta, own, script] = (head?.childNodes ?? []).filter(
      (n) => !n.nodeName.startsWith("#"),
    );
    expect(
      [page, meta?.nodeName, attr(meta, "http-equiv")],
      JSON.stringify(page),
    ).toEqual([page, "meta", "Content-Security-Policy"]);
    expect(attr(meta, "content"), JSON.stringify(page)).toContain(
      "default-src",
    );
    expect(attr(own, "content"), JSON.stringify(page)).toMatch(
      /^script-src 'nonce-[0-9a-f]{64}'$/,
    );
    expect(script?.nodeName, JSON.stringify(page)).toBe("script");
    expect(scriptText(script)).toContain("open-cowork-artifact");
  }
});

test("the_csp_meta_precedes_the_shim_in_head_under_the_sandbox_bootstrap", () => {
  for (const page of ADVERSARIAL) {
    const doc = parse(sandboxed(secured(page))) as Node;
    const head = child(child(doc, "html"), "head");
    const kids = (head?.childNodes ?? []).filter(
      (n) => !n.nodeName.startsWith("#"),
    );
    const meta = kids.findIndex(
      (n) => attr(n, "http-equiv") === "Content-Security-Policy",
    );
    const shim = kids.findIndex((n) =>
      scriptText(n).includes("open-cowork-artifact"),
    );
    expect([page, meta >= 0, shim > meta], JSON.stringify(page)).toEqual([
      page,
      true,
      true,
    ]);
  }
});

test("the_pages_own_html_and_body_attributes_survive", () => {
  const html = child(
    parsed(
      '<!doctype html><html lang="en"><head><title>T</title></head><body class="c"><p>x</p></body></html>',
    ),
    "html",
  );
  expect(attr(html, "lang")).toBe("en");
  expect(attr(child(html, "body"), "class")).toBe("c");
});
