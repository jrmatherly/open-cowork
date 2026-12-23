/**
 * The run pod's `skills/server.js`. Its `off` option names the skills switched off for the agent: it refuses to read
 * them and drops them from what `list_skills` and `search_capabilities` answer. It steers the agent and is not a security boundary.
 */
export const AGENT_SKILLS_PLUGIN_JS = `// Open CoWork's agent skill switches for OpenCode 2.x, rendered by the org server.
export default {
  id: "cowork.agent-skills",
  setup: async (ctx) => {
    const off = new Set(ctx.options.off ?? []);
    if (!off.size || typeof ctx.tool?.hook !== "function") return;
    // The three spellings the helper takes (mcp/helper-rpc.ts SKILL_NAME).
    const nameOf = (v) => (typeof v === "string" ? v.replace(/^(skill:|plugin:[^:]*:)/, "") : "");
    await ctx.tool.hook("execute.before", (evt) => {
      // Any tool that reads an MCP resource, \`read_mcp_resource\` in a routine.
      const uri = /^skill:\\/\\/([^/]+)\\//.exec(evt.input?.uri ?? "")?.[1];
      if (off.has(uri)) throw new Error(\`The skill "\${uri}" is turned off for this agent.\`);
      if (evt.tool !== "tools_get_skill" && evt.tool !== "tools_execute_capability") return;
      const name = nameOf(evt.input?.name);
      if (off.has(name)) throw new Error(\`The skill "\${name}" is turned off for this agent.\`);
    });
    await ctx.tool.hook("execute.after", (evt) => {
      if (evt.tool !== "tools_list_skills" && evt.tool !== "tools_search_capabilities") return;
      const keep = (s) => {
        const kept = s.split("\\n").filter((l) => !off.has(/^- ([a-z0-9-]+) \\(/.exec(l)?.[1])).join("\\n");
        // With no skill left, the list is empty and a search ends at its heading (mcp/helper-rpc.ts searchCapabilities).
        return kept === s ? s : kept.replace(/^$|Organization skills matching your search:$/, "The organization skills found are turned off for this agent.");
      };
      const content = evt.result?.content;
      for (const c of Array.isArray(content) ? content : []) if (typeof c?.text === "string") c.text = keep(c.text);
      if (typeof evt.result?.output === "string") evt.result.output = keep(evt.result.output);
    });
  },
};
`;
