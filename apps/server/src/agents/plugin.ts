/** The tool names the model sees: OpenCode prefixes each with its namespace. */
export const AGENT_TOOLS = [
  "agent_propose_routine",
  "agent_pause_routine",
  "agent_set_brief",
  "agent_remember",
] as const;

/**
 * The turn's `server.js`, mounted read-only beside the web-search plugin. Plain JS with no
 * dependencies and no network call: the server reads each completed call from the turn's
 * output and files it as a change request (D41). `schedule` is a bare object so a wrong
 * first guess reaches the server, which validates it, instead of failing the tool call.
 */
export const AGENT_PLUGIN_JS = `// Open CoWork's personal-agent tools for OpenCode 2.x, rendered by the org server.
const sent = async () => ({ output: "Sent to the owner to approve." });
const options = { namespace: "agent", codemode: false };

export default {
  id: "cowork.agent",
  setup: async (ctx) => {
    await ctx.tool.transform((t) => {
      t.add({
        name: "propose_routine",
        options,
        description:
          "Ask the person to approve a new routine that runs on a schedule in the cloud. Its instructions are the whole task and must be complete on their own.",
        input: {
          type: "object",
          required: ["name", "instructions", "schedule"],
          properties: {
            name: { type: "string" },
            instructions: { type: "string" },
            schedule: { type: "object" },
          },
        },
        output: { type: "string" },
        execute: sent,
      });
      t.add({
        name: "pause_routine",
        options,
        description: "Ask the person to approve pausing one of your routines.",
        input: {
          type: "object",
          required: ["routineId"],
          properties: { routineId: { type: "string" } },
        },
        output: { type: "string" },
        execute: sent,
      });
      t.add({
        name: "set_brief",
        options,
        description: "Ask the person to approve a new description of your job.",
        input: {
          type: "object",
          required: ["brief"],
          properties: { brief: { type: "string" } },
        },
        output: { type: "string" },
        execute: sent,
      });
      t.add({
        name: "remember",
        options,
        description:
          "Ask the person to approve one short fact or preference to add to your memory notes.",
        input: {
          type: "object",
          required: ["note"],
          properties: { note: { type: "string" } },
        },
        output: { type: "string" },
        execute: sent,
      });
    });
  },
};
`;
