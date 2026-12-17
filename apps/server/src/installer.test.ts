import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const sh = readFileSync(
  new URL("../../../scripts/install-macos.sh", import.meta.url),
  "utf8",
);

type Doc = Record<string, unknown>;
type Installer = {
  bootstrapNeedsWrite(doc: unknown, origin: string, api: string): boolean;
  mergeBootstrap(doc: unknown, origin: string, api: string, now: string): Doc;
};

// Lifted as text: Linux CI has no osascript to run the script's JavaScript.
function installer(): Installer {
  const found = [
    ...sh.matchAll(
      /^function (mergeBootstrap|bootstrapNeedsWrite)\([\s\S]*?\n}\n/gm,
    ),
  ];
  expect(found.map((m) => m[1]).sort()).toEqual([
    "bootstrapNeedsWrite",
    "mergeBootstrap",
  ]);
  return new Function(
    `${found.map((m) => m[0]).join("")}return { bootstrapNeedsWrite, mergeBootstrap };`,
  )() as Installer;
}

const ORIGIN = "https://cowork.example.test";
const NOW = "2026-12-17T00:00:00Z";
const SET = {
  baseUrl: ORIGIN,
  apiBaseUrl: ORIGIN,
  requireSignin: false,
  requireActivation: true,
  writtenAt: NOW,
};

test("installer_sets_require_activation", () => {
  expect(installer().mergeBootstrap({}, ORIGIN, ORIGIN, NOW)).toEqual(SET);
});

test.each([[null], ["text"], [["a"]]])(
  "installer_treats_%j_as_an_empty_file",
  (doc) => {
    const { bootstrapNeedsWrite, mergeBootstrap } = installer();
    expect(bootstrapNeedsWrite(doc, ORIGIN, ORIGIN)).toBe(true);
    expect(mergeBootstrap(doc, ORIGIN, ORIGIN, NOW)).toEqual(SET);
  },
);

test("installer_keeps_the_apps_activation_record", () => {
  const doc = {
    baseUrl: "https://old.example.test",
    enterpriseActivation: {
      activatedAt: "2026-12-17T01:00:00Z",
      denBaseUrl: ORIGIN,
    },
    x: 1,
  };
  expect(installer().mergeBootstrap(doc, ORIGIN, ORIGIN, NOW)).toEqual({
    ...SET,
    enterpriseActivation: doc.enterpriseActivation,
    x: 1,
  });
});

test("installer_drops_the_old_servers_fields_on_a_switch_only", () => {
  const { mergeBootstrap } = installer();
  const scoped = {
    brandAppName: "Old",
    brandLogoUrl: "https://old.example.test/l.png",
    brandIconUrl: "https://old.example.test/i.png",
    claimLinks: [],
    handoff: { grant: "x" },
    prepared: { x: 1 },
  };
  const from = (baseUrl: string) =>
    mergeBootstrap({ ...scoped, baseUrl, x: 1 }, ORIGIN, ORIGIN, NOW);
  expect(from("https://old.example.test")).toEqual({ ...SET, x: 1 });
  expect(from(ORIGIN)).toEqual({ ...SET, ...scoped, x: 1 });
});

// Activation turns this on in the app; a later rewrite must not turn it off.
test("installer_keeps_required_sign_in_for_the_same_server_only", () => {
  const { mergeBootstrap } = installer();
  const from = (baseUrl: string) =>
    mergeBootstrap({ baseUrl, requireSignin: true }, ORIGIN, ORIGIN, NOW);
  expect(from(ORIGIN)).toEqual({ ...SET, requireSignin: true });
  expect(from("https://old.example.test")).toEqual(SET);
});

test("bootstrap_needs_write_without_require_activation", () => {
  const { bootstrapNeedsWrite } = installer();
  const doc = { baseUrl: ORIGIN, apiBaseUrl: ORIGIN };
  expect(bootstrapNeedsWrite(doc, ORIGIN, ORIGIN)).toBe(true);
  const other = "https://other.example.test";
  expect(bootstrapNeedsWrite(SET, other, ORIGIN)).toBe(true);
  expect(bootstrapNeedsWrite(SET, ORIGIN, other)).toBe(true);
});

test("bootstrap_is_same_when_set", () => {
  expect(installer().bootstrapNeedsWrite(SET, ORIGIN, ORIGIN)).toBe(false);
});

test("the installer never names the activation record", () => {
  expect(sh).not.toContain("enterpriseActivation");
});
