import { randomUUID } from "node:crypto";
import {
  desktopManagedConfig,
  publish,
  saveDraft,
  withTx,
} from "@open-cowork/core";
import { beforeAll, beforeEach, expect, test } from "vitest";
import type { MemberToolCaller } from "../member-tools/mcp.js";
import { seedUser, U1 } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import { askInForce, recordAppliedConfig } from "./ask.js";

forEachServerEngine("ask in force", ({ deps, db }) => {
  let caller: MemberToolCaller;
  const publishConfig = (cfg: object) =>
    withTx(db, async (t) => {
      const { version } = await saveDraft(t, deps.config.org.id, cfg, U1);
      await publish(t, deps.config.org.id, version, U1);
      return version;
    });
  /** Publishes `cfg` and returns the hash the desktop would echo. */
  const published = async (cfg: object) => {
    const version = await publishConfig(cfg);
    return desktopManagedConfig(cfg, version)?.hash ?? "";
  };
  const ask = (tool = "workspace_shell") => askInForce(deps, caller, tool);

  beforeAll(() => seedUser(db, U1));
  beforeEach(() => {
    caller = {
      userId: U1,
      kind: "desktop",
      subjectRef: randomUUID(),
      isAdmin: false,
    };
  });

  test("no_published_config_is_no_rule", async () => {
    await publishConfig({});
    expect(await ask()).toBe("no_rule");
  });

  test("an_exact_ask_a_backend_wildcard_ask_and_an_all_tools_ask_each_count", async () => {
    for (const key of [
      "tools_member-tools_workspace_shell",
      "tools_member-tools_*",
      "tools_*",
    ]) {
      const hash = await published({ permission: { [key]: "ask" } });
      recordAppliedConfig(caller.subjectRef ?? "", hash);
      expect(await ask(), key).toBe("ok");
    }
  });

  test("a_deny_alone_is_no_rule", async () => {
    const hash = await published({
      permission: { "tools_member-tools_workspace_shell": "deny" },
    });
    recordAppliedConfig(caller.subjectRef ?? "", hash);
    expect(await ask()).toBe("no_rule");
  });

  test("an_ask_for_another_tool_is_no_rule", async () => {
    const hash = await published({
      permission: { "tools_member-tools_workspace_write_file": "ask" },
    });
    recordAppliedConfig(caller.subjectRef ?? "", hash);
    expect(await ask()).toBe("no_rule");
    expect(await ask("workspace_write_file")).toBe("ok");
  });

  test("a_pattern_rule_other_than_star_is_no_rule", async () => {
    const hash = await published({
      permission: { "tools_member-tools_workspace_shell": { "ls*": "ask" } },
    });
    recordAppliedConfig(caller.subjectRef ?? "", hash);
    expect(await ask()).toBe("no_rule");
  });

  test("the_session_must_have_applied_the_current_hash", async () => {
    const old = await published({
      permission: { "tools_member-tools_workspace_shell": "ask" },
    });
    const current = await published({
      permission: { "tools_member-tools_*": "ask" },
    });
    expect(await ask()).toBe("not_applied");
    recordAppliedConfig(caller.subjectRef ?? "", old);
    expect(await ask()).toBe("not_applied");
    recordAppliedConfig(caller.subjectRef ?? "", current);
    expect(await ask()).toBe("ok");
    expect(
      await askInForce(
        deps,
        { ...caller, subjectRef: null },
        "workspace_shell",
      ),
    ).toBe("not_applied");
  });

  test("a_new_publish_needs_a_new_apply", async () => {
    const hash = await published({
      permission: { "tools_member-tools_workspace_shell": "ask" },
    });
    recordAppliedConfig(caller.subjectRef ?? "", hash);
    expect(await ask()).toBe("ok");
    await published({
      permission: {
        "tools_member-tools_workspace_shell": "ask",
        tools_github_create_issue: "ask",
      },
    });
    expect(await ask()).toBe("not_applied");
  });
});
