import { expect, test } from "vitest";
import { EMPTY_CATALOG, type OrgAgent, type SkillCatalog } from "./catalog.js";
import { podAgentMap } from "./pod-agents.js";

const agent = (name: string, instructions: string, description = "D") =>
  ({
    name,
    configObjectId: `cob_${name}`,
    description,
    instructions,
    mode: "subagent",
  }) satisfies OrgAgent;
const catalog = (...agents: OrgAgent[]): SkillCatalog => ({
  ...EMPTY_CATALOG,
  agents,
});
const KiB = 1024;
const quiet = () => {};

test("maps instructions to prompt and keeps only three fields", () => {
  expect(podAgentMap(catalog(agent("a", "Do A.")), quiet)).toEqual({
    a: { description: "D", mode: "subagent", prompt: "Do A." },
  });
});

test("keeps name order", () => {
  const map = podAgentMap(catalog(agent("a", "A"), agent("b", "B")), quiet);
  expect(Object.keys(map)).toEqual(["a", "b"]);
});

test("drops an entry that would cross 128 KiB and keeps later ones", () => {
  const map = podAgentMap(
    catalog(
      agent("a", "a".repeat(100 * KiB)),
      agent("b", "b".repeat(100 * KiB)),
      agent("c", "c".repeat(20 * KiB)),
    ),
    quiet,
  );
  expect(Object.keys(map)).toEqual(["a", "c"]);
});

test("measures UTF-8 bytes of {[name]: entry}", () => {
  const base = (description: string) =>
    Buffer.byteLength(
      JSON.stringify({ a: { description, mode: "subagent", prompt: "" } }),
    );
  // "é" is two UTF-8 bytes, so the rest must be even to land on the cap.
  const description = base("D") % 2 === 0 ? "D" : "DD";
  const n = (128 * KiB - base(description)) / 2;
  const exact = "é".repeat(n);
  expect(
    Object.keys(podAgentMap(catalog(agent("a", exact, description)), quiet)),
  ).toEqual(["a"]);
  expect(
    Object.keys(
      podAgentMap(catalog(agent("a", `${exact}x`, description)), quiet),
    ),
  ).toEqual([]);
});

test("logs one line per catalogue naming dropped agents", () => {
  const lines: string[] = [];
  const c = catalog(
    agent("a", "a".repeat(100 * KiB)),
    agent("b", "b".repeat(100 * KiB)),
  );
  podAgentMap(c, (l) => lines.push(l));
  podAgentMap(c, (l) => lines.push(l));
  expect(lines).toEqual([
    "warn: org agents over 128 KiB for workspaces and the CLI: b",
  ]);
});

test("an empty catalogue gives {}", () => {
  const lines: string[] = [];
  expect(podAgentMap(EMPTY_CATALOG, (l) => lines.push(l))).toEqual({});
  expect(lines).toEqual([]);
});
