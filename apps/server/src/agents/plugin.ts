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
 *
 * Its setup also keeps only the newest images in the session named by its `session` option:
 * `keepImages` of them, or 16 without that option.
 */
export const AGENT_PLUGIN_JS = `// Open CoWork's personal-agent tools for OpenCode 2.x, rendered by the org server.
const sent = async () => ({ output: "Sent for approval." });
const options = { namespace: "agent", codemode: false };

const KEEP_IMAGES = 16;

// OpenCode keeps a copy of every image and loads the whole session on each turn, so without this a chat
// outgrows the pod's memory. Setup runs before that load and before this turn's message is stored.
async function dropOldImages({ session, keepImages = KEEP_IMAGES } = {}) {
  const { Database } = await import("bun:sqlite");
  const db = new Database(process.env.OPENCODE_DB, { readwrite: true, create: false });
  try {
    db.exec("pragma busy_timeout = 1000");
    db.exec("begin immediate");
    try {
      const messages = db.prepare(
        "select id, (select count(*) from json_each(data, '$.files') where value ->> '$.mime' like 'image/%') images" +
          " from session_message where session_id = ? and type = 'user' order by seq desc",
      ).all(session);
      let left = keepImages;
      for (const { id, images } of messages) {
        if (images === 0 || (left -= images) >= 0) continue;
        const data = JSON.parse(db.prepare("select data from session_message where id = ?").get(id).data);
        const files = data.files.filter((f) => !/^image\\//i.test(f.mime));
        data.files = files.length ? files : undefined;
        data.text = (data.text ?? "") + "\\n[Older images removed from this chat: " + images + "]";
        db.prepare("update session_message set data = ? where id = ?").run(JSON.stringify(data), id);
      }
      db.exec("commit");
    } catch (e) {
      // Bun's close alone keeps the lock until it collects the statements.
      db.exec("rollback");
      throw e;
    }
  } finally {
    db.close();
  }
}

export default {
  id: "cowork.agent",
  setup: async (ctx) => {
    // The turn runs all the same: another OpenCode version may store its session in another way. In a chat turn
    // OpenCode discards this warning, so turn-smoke.test.ts is what notices such a version.
    await dropOldImages(ctx.options).catch((e) =>
      console.warn("warn: old images stay in the session " + (e?.code ?? e?.name)),
    );
    await ctx.tool.transform((t) => {
      t.add({
        name: "propose_routine",
        options,
        description:
          "Ask for approval of a new routine that runs on a schedule in the cloud. Its instructions are the whole task and must be complete on their own.",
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
        description: "Ask for approval to pause one of your routines.",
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
        description: "Ask for approval of a new description of your job.",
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
          "Ask for approval to add one short fact or preference to your memory notes.",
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
