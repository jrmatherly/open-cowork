/**
 * The run pod's `tag/server.js`. With an `agentId` option it sets `User-Agent: ocw-agent/<agentId>` on every
 * `ocw-llms` model request, which ingest reads to attribute spend (usage/ingest.ts `agentTagOf`). A model-config
 * User-Agent can't do this: OpenCode 2.5.1 overwrites it, and `model.request` runs after that.
 */
export const AGENT_TAG_PLUGIN_JS = `// Open CoWork's agent spend tag for OpenCode 2.x, rendered by the org server.
export default {
  id: "cowork.agent-tag",
  setup: async (ctx) => {
    const { agentId } = ctx.options;
    if (typeof agentId !== "string" || !agentId) return;
    await ctx.session.hook(
      "model.request",
      (evt) => {
        // Header keys are case-sensitive here, so drop OpenCode's own before setting ours.
        for (const k of Object.keys(evt.headers)) if (k.toLowerCase() === "user-agent") delete evt.headers[k];
        evt.headers["User-Agent"] = "ocw-agent/" + agentId;
      },
      { providerID: "ocw-llms" },
    );
  },
};
`;
