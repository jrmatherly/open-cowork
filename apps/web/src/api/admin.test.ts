import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_TEXT, errorText } from "./admin";
import { ApiError } from "./client";

const notFound = new ApiError(404, "not_found", "raw message", {});

describe("errorText", () => {
  it("a page entry wins over the default", () => {
    expect(errorText(notFound, { not_found: "X" })).toBe("X");
  });

  it("a default is used when the page has none", () => {
    expect(errorText(notFound)).toBe(DEFAULT_TEXT.not_found);
  });

  it("an unknown code falls back to the message", () => {
    expect(errorText(new ApiError(400, "odd_code", "raw message", {}))).toBe(
      "raw message",
    );
  });
});

it("no page text names a plan decision or a phase", () => {
  // jsdom gives import.meta.url an http scheme, so the path comes from dirname.
  const dir = join(import.meta.dirname, "../pages");
  const hits = readdirSync(dir)
    .filter((f) => f.endsWith(".tsx") && !f.includes(".test."))
    .flatMap((f) =>
      readFileSync(join(dir, f), "utf8")
        .split("\n")
        .map((line, i) => `${f}:${i + 1}: ${line.trim()}`)
        .filter((l) => /D7 decision|Seeded by P4|\(cowork_users\)/.test(l)),
    );
  expect(hits).toEqual([]);
});
