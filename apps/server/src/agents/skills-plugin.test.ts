import { beforeAll, expect, test } from "vitest";
import { AGENT_SKILLS_PLUGIN_JS } from "./skills-plugin.js";

type Evt = {
  tool: string;
  input?: unknown;
  result?: { content?: { type: string; text?: string }[]; output?: unknown };
};
type Hook = (evt: Evt) => void;
type Plugin = { setup: (ctx: object) => Promise<void> };

let plugin: Plugin;
beforeAll(async () => {
  plugin = (
    await import(
      `data:text/javascript;base64,${Buffer.from(AGENT_SKILLS_PLUGIN_JS).toString("base64")}`
    )
  ).default;
});

async function hooksWith(options: object) {
  const hooks: Record<string, Hook> = {};
  await plugin.setup({
    options,
    tool: {
      hook: async (name: string, cb: Hook) => {
        hooks[name] = cb;
      },
    },
  });
  return hooks;
}
const before = async (evt: Evt) =>
  (await hooksWith({ off: ["beta"] }))["execute.before"]?.(evt);

const REFUSED = 'The skill "beta" is turned off for this agent.';

test.each(["beta", "skill:beta", "plugin:org-skills:beta"])(
  "a_skill_that_is_off_is_refused_as_%s",
  async (name) => {
    for (const tool of ["tools_get_skill", "tools_execute_capability"])
      await expect(before({ tool, input: { name } })).rejects.toThrow(REFUSED);
  },
);

test("a_resource_read_of_a_skill_that_is_off_is_refused", async () => {
  for (const uri of ["skill://beta/SKILL.md", "skill://beta/notes.md"])
    await expect(
      before({ tool: "read_mcp_resource", input: { server: "tools", uri } }),
    ).rejects.toThrow(REFUSED);
});

test("another_skill_and_another_tool_pass", async () => {
  for (const evt of [
    { tool: "tools_get_skill", input: { name: "alpha" } },
    { tool: "tools_get_skill", input: { name: "beta-two" } },
    { tool: "tools_get_skill", input: undefined },
    { tool: "tools_github_get", input: { name: "beta" } },
    { tool: "read_mcp_resource", input: { uri: "skill://alpha/SKILL.md" } },
  ])
    await expect(before(evt)).resolves.toBeUndefined();
});

test("both_lists_lose_only_the_lines_that_are_off", async () => {
  const after = (await hooksWith({ off: ["beta"] }))["execute.after"] as Hook;
  const line = (n: string) => `- ${n} (plugin:org-skills:${n}): About beta.`;
  const all = ["Head.", "", line("alpha"), line("beta"), line("beta-two")];
  const kept = all.filter((l) => l !== line("beta")).join("\n");
  const evtOf = (tool: string) => ({
    tool,
    result: {
      content: [{ type: "text", text: all.join("\n") }, { type: "image" }],
      output: all.join("\n"),
    },
  });
  for (const tool of ["tools_list_skills", "tools_search_capabilities"]) {
    const evt = evtOf(tool);
    after(evt);
    expect(evt.result).toEqual({
      content: [{ type: "text", text: kept }, { type: "image" }],
      output: kept,
    });
  }
  const other = evtOf("tools_github_list");
  after(other);
  expect(other).toEqual(evtOf("tools_github_list"));
});

test("without_a_tool_hook_or_a_skill_off_it_does_nothing", async () => {
  await plugin.setup({ options: { off: ["beta"] } });
  await plugin.setup({ options: { off: ["beta"] }, tool: {} });
  expect(await hooksWith({})).toEqual({});
  expect(await hooksWith({ off: [] })).toEqual({});
});
