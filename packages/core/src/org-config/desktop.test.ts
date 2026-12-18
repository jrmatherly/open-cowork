import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { desktopManagedConfig, desktopSettingsOf } from "./desktop.js";
import { OCW_DESKTOP_MCP_ID } from "./validate.js";

test("no published config, or none for the desktop, gives no settings", () => {
  expect(desktopSettingsOf(null)).toEqual({});
  expect(desktopSettingsOf({})).toEqual({});
  expect(desktopSettingsOf({ model: "ocw-llms/m1" })).toEqual({});
});

test("a published ocw_desktop.prompt comes through", () => {
  expect(
    desktopSettingsOf({ ocw_desktop: { prompt: "Answer in plain English." } }),
  ).toEqual({ prompt: "Answer in plain English." });
});

describe("desktopManagedConfig", () => {
  const rules = (permission: unknown) =>
    desktopManagedConfig({ permission }, 1)?.config.permissions;
  const policies = (permission: unknown) =>
    desktopManagedConfig({ permission }, 1)?.config.policies;
  const deny = (resource: string) => ({
    action: "tool.use",
    effect: "deny",
    resource,
  });

  test("rewrites a tools_ ask to the desktop's server name", () => {
    const out = desktopManagedConfig(
      { permission: { tools_github_create_issue: "ask" } },
      7,
    );
    expect(out?.config.permissions).toEqual([
      {
        action: "openwork-cloud_github_create_issue",
        resource: "*",
        effect: "ask",
      },
    ]);
    expect(out).toMatchObject({
      name: "org-config",
      version: 7,
      source: "Open CoWork org config",
      locked: true,
    });
  });

  test("keeps a backend wildcard", () => {
    expect(rules({ "tools_docs_*": "ask" })?.[0]?.action).toBe(
      "openwork-cloud_docs_*",
    );
    expect(rules({ "tools_*": "ask" })?.[0]?.action).toBe("openwork-cloud_*");
  });

  test("sends a deny as a tool.use policy", () => {
    expect(policies({ tools_x_a: "deny" })).toEqual([
      deny("openwork-cloud_x_a:*"),
    ]);
  });

  test("turns a pattern map into one rule or policy per pattern", () => {
    expect(
      rules({ tools_x_run: { "*": "ask", "prod*": "ask", dev: "deny" } }),
    ).toEqual([
      { action: "openwork-cloud_x_run", resource: "*", effect: "ask" },
      { action: "openwork-cloud_x_run", resource: "prod*", effect: "ask" },
    ]);
    expect(
      policies({ tools_x_run: { "*": "ask", "prod*": "ask", dev: "deny" } }),
    ).toEqual([deny("openwork-cloud_x_run:dev")]);
  });

  test("a pattern-map deny keeps its pattern in the resource", () => {
    const out = desktopManagedConfig(
      { permission: { tools_x_run: { "*": "ask", "prod*": "deny" } } },
      1,
    );
    expect(out?.config.permissions).toEqual([
      { action: "openwork-cloud_x_run", resource: "*", effect: "ask" },
    ]);
    expect(out?.config.policies).toEqual([deny("openwork-cloud_x_run:prod*")]);
  });

  test("keeps asks as rules and denies as policies", () => {
    const out = desktopManagedConfig(
      { permission: { "tools_x_*": "ask", tools_x_delete: "deny" } },
      1,
    );
    expect(out?.config.permissions).toEqual([
      { action: "openwork-cloud_x_*", resource: "*", effect: "ask" },
    ]);
    expect(out?.config.policies).toEqual([deny("openwork-cloud_x_delete:*")]);
    expect(Object.keys(out?.config ?? {})).toEqual(["permissions", "policies"]);
  });

  test("a deny-only config has no permissions key", () => {
    const out = desktopManagedConfig({ permission: { tools_x_a: "deny" } }, 1);
    expect(Object.keys(out?.config ?? {})).toEqual(["policies"]);
  });

  test("an ask-only config has no policies key", () => {
    const out = desktopManagedConfig({ permission: { tools_x_a: "ask" } }, 1);
    expect(Object.keys(out?.config ?? {})).toEqual(["permissions"]);
  });

  test("keeps the published order of denies", () => {
    expect(policies({ tools_x_b: "deny", tools_x_a: "deny" })).toEqual([
      deny("openwork-cloud_x_b:*"),
      deny("openwork-cloud_x_a:*"),
    ]);
  });

  test("leaves out every key that is not an org tool", () => {
    expect(
      rules({
        "*": "deny",
        bash: "ask",
        edit: "deny",
        websearch: "ask",
        "t*": "deny",
        tools_x_a: "ask",
      }),
    ).toEqual([{ action: "openwork-cloud_x_a", resource: "*", effect: "ask" }]);
  });

  test("never emits allow", () => {
    expect(
      desktopManagedConfig(
        { permission: { tools_x_a: "allow", tools_x_b: { "*": "allow" } } },
        1,
      ),
    ).toBeUndefined();
    const config = desktopManagedConfig(
      {
        permission: {
          tools_x_a: "allow",
          tools_x_b: { "*": "allow", p: "deny" },
          tools_x_c: "ask",
        },
      },
      1,
    )?.config;
    expect(config?.permissions?.map((r) => r.effect)).toEqual(["ask"]);
    expect(config?.policies?.map((p) => p.effect)).toEqual(["deny"]);
  });

  test("is undefined with no org-tool rule", () => {
    expect(desktopManagedConfig(null, 1)).toBeUndefined();
    expect(desktopManagedConfig({}, 1)).toBeUndefined();
    expect(desktopManagedConfig({ permission: "ask" }, 1)).toBeUndefined();
    expect(
      desktopManagedConfig({ permission: { bash: "ask" } }, 1),
    ).toBeUndefined();
  });

  test("keeps the published order of asks", () => {
    expect(rules({ tools_x_b: "ask", "tools_x_*": "ask" })).toEqual([
      { action: "openwork-cloud_x_b", resource: "*", effect: "ask" },
      { action: "openwork-cloud_x_*", resource: "*", effect: "ask" },
    ]);
  });

  test("hash is 64 hex characters, ignores the version and changes with the rules", () => {
    const one = { permission: { tools_x_a: "ask" } };
    const h3 = desktopManagedConfig(one, 3)?.hash;
    expect(h3).toMatch(/^[a-f0-9]{64}$/);
    expect(desktopManagedConfig(one, 4)?.hash).toBe(h3);
    const two = { permission: { tools_x_a: "ask", tools_x_b: "deny" } };
    expect(desktopManagedConfig(two, 3)?.hash).not.toBe(h3);
    const denied = { permission: { tools_x_a: "deny" } };
    expect(desktopManagedConfig(denied, 3)?.hash).not.toBe(h3);
  });

  test("hash is over the client's canonical JSON", () => {
    const canonical =
      '{"permissions":[{"action":"openwork-cloud_x_a","effect":"ask","resource":"*"}]}';
    expect(
      desktopManagedConfig({ permission: { tools_x_a: "ask" } }, 1)?.hash,
    ).toBe(createHash("sha256").update(canonical).digest("hex"));
  });

  test("a deny-only hash is over the client's canonical JSON", () => {
    const canonical =
      '{"policies":[{"action":"tool.use","effect":"deny","resource":"openwork-cloud_x_a:*"}]}';
    expect(
      desktopManagedConfig({ permission: { tools_x_a: "deny" } }, 1)?.hash,
    ).toBe(createHash("sha256").update(canonical).digest("hex"));
  });

  test("every action starts with the desktop's server name", () => {
    const config = desktopManagedConfig(
      {
        permission: {
          "*": "deny",
          bash: "ask",
          "tools_*": "ask",
          tools_x_run: { "*": "ask", "prod*": "deny" },
          tools_y_delete: "deny",
        },
      },
      1,
    )?.config;
    const names = [
      ...(config?.permissions ?? []).map((r) => r.action),
      ...(config?.policies ?? []).map((p) => p.resource),
    ];
    expect(names).toHaveLength(4);
    expect(names.every((n) => n.startsWith(`${OCW_DESKTOP_MCP_ID}_`))).toBe(
      true,
    );
  });
});
