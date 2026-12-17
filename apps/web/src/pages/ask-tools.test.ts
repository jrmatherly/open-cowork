import { expect, it } from "vitest";
import { askKey, askKeysOf, withAsk, withoutAsk } from "./ask-tools";

it("askKey names a tool the way OpenCode does", () => {
  expect(askKey("google-drive", "create_file")).toBe(
    "tools_google-drive_create_file",
  );
  expect(askKey("github", null)).toBe("tools_github_*");
  expect(askKey("a.b", "x y")).toBe("tools_a_b_x_y");
});

it("askKeysOf lists only the tools_ keys set to ask", () => {
  expect(
    askKeysOf({
      permission: { edit: "ask", tools_x_a: "ask", "tools_x_*": "deny" },
    }),
  ).toEqual(["tools_x_a"]);
  expect(askKeysOf({ permission: "ask" })).toEqual([]);
  expect(askKeysOf({})).toEqual([]);
});

it("with_ask_keeps_other_rules", () => {
  expect(
    withAsk(
      { share: "manual", permission: { edit: "deny", "tools_x_*": "deny" } },
      "tools_y_z",
    ),
  ).toEqual({
    share: "manual",
    permission: { edit: "deny", "tools_x_*": "deny", tools_y_z: "ask" },
  });
  expect(withAsk({}, "tools_y_z")).toEqual({
    permission: { tools_y_z: "ask" },
  });
});

it("with_ask_refuses_a_string_permission", () => {
  expect(withAsk({ permission: "ask" }, "tools_y_z")).toBeNull();
  expect(withAsk({ permission: "deny" }, "tools_y_*")).toBeNull();
});

it.each<[string, string, unknown]>([
  ["tools_x_create", "tools_x_create", "deny"],
  ["tools_x_create", "tools_x_create", { "a*": "deny" }],
  ["tools_x_*", "tools_x_*", "deny"],
])("with_ask_leaves_a_deny_on_the_same_key: %s", (key, rule, value) => {
  const config = { permission: { [rule]: value } };
  expect(withAsk(config, key)).toBe(config);
});

// The last matching rule wins in OpenCode, so an ask added beside these would undo the deny.
it.each<[string, string, unknown]>([
  ["tools_x_create", "*", "deny"],
  ["tools_x_create", "tools_*", "deny"],
  ["tools_x_create", "tools_x_*", "deny"],
  ["tools_x_create", "tools_x_creat?", "deny"],
  ["tools_x_create", "tools_x_*", { "*": "deny" }],
  // OpenCode makes a trailing " *" optional, and ignores case on Windows.
  ["tools_x_create", "tools_x* *", "deny"],
  ["tools_x_create", "tools_x_*", { "* *": "deny" }],
  ["tools_x_create", "tools_X_*", "deny"],
  ["tools_x_*", "tools_X*", "deny"],
  ["tools_x_*", "tools_X_*", "deny"],
  ["tools_x_*", "tools_X_b", "deny"],
  ["tools_x_*", "*", "deny"],
  ["tools_x_*", "tools_*", "deny"],
  ["tools_x_*", "tools_*_delete", "deny"],
  ["tools_x_*", "tools_?_delete", "deny"],
  ["tools_x_*", "tools_*", { "*": "deny" }],
])("with_ask_leaves_a_covering_deny: %s under %s", (key, rule, value) => {
  const config = { permission: { [rule]: value, edit: "ask" } };
  expect(withAsk(config, key)).toBe(config);
});

it.each<[string, string, unknown]>([
  ["tools_x_create", "tools_y_*", "deny"],
  ["tools_x_create", "tools_x_create_all", "deny"],
  ["tools_x_create", "tools_x.create", "deny"],
  ["tools_x_create", "tools_*", "ask"],
  ["tools_x_create", "*", { "rm *": "deny" }],
  // Longer keys sort after the backend's wildcard, so these denies keep winning.
  ["tools_x_*", "tools_x_delete", "deny"],
  ["tools_x_*", "tools_x_delete_*", "deny"],
])("with_ask adds %s beside %s, which it cannot undo", (key, rule, value) => {
  expect(withAsk({ permission: { [rule]: value } }, key)).toEqual({
    permission: { [rule]: value, [key]: "ask" },
  });
});

it("withoutAsk removes only an ask", () => {
  const k = "tools_x_a";
  const denied = { permission: { [k]: "deny" } };
  expect(withoutAsk(denied, k)).toEqual(denied);
  expect(withoutAsk({ permission: "ask" }, k)).toEqual({ permission: "ask" });
  expect(withoutAsk({ permission: { [k]: "ask" } }, k)).toEqual({});
  expect(
    withoutAsk({ model: "m", permission: { [k]: "ask", edit: "deny" } }, k),
  ).toEqual({ model: "m", permission: { edit: "deny" } });
});
