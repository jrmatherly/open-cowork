import { describe, expect, test } from "vitest";
import { notMemberPage, signInFailedPage } from "./pages.js";

describe("access pages", () => {
  test("name the configured users group", async () => {
    expect(String(await notMemberPage("eng_team"))).toContain(
      "add you to eng_team.",
    );
    expect(String(await signInFailedPage("eng_team"))).toContain(
      "add you to eng_team.",
    );
  });

  test("escape the group name", async () => {
    expect(String(await notMemberPage("<b>x</b>"))).toContain(
      "&lt;b&gt;x&lt;/b&gt;",
    );
  });
});
