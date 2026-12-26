// Serves the real built helper (dist/mcp/helper-rpc.js), so the smoke test exercises Task 10's logic, not a copy.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { helperRpc, pageServers } from "./helper-rpc.js";

// A full OrgSkill by hand: the ConfigMap ships only these two files, so catalog.js is not here to import.
const markdown =
  "---\nname: smoke-skill\ndescription: The smoke test's skill.\n---\nSMOKE-SKILL-BODY\n";
const bytes = Buffer.from(markdown, "utf8");
const CATALOG = {
  revision: "smoke",
  pluginName: "Org skills",
  skills: [
    {
      name: "smoke-skill",
      capability: "plugin:org-skills:smoke-skill",
      url: "skill://smoke-skill/SKILL.md",
      description: "The smoke test's skill.",
      markdown,
      digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      size: bytes.length,
      files: [],
    },
  ],
  agents: [
    {
      configObjectId: "cob_smokeagent",
      name: "smoke-agent",
      description: "The smoke test's agent.",
      instructions: "SMOKE-AGENT-BODY",
      mode: "all",
    },
    // With the one above, the loader's caps: 32 agents of 32 KiB. Quotes and line breaks grow most in the twice-encoded reply.
    ...Array.from({ length: 31 }, (_, i) => ({
      configObjectId: `cob_bigagent${i}`,
      name: `big-agent-${i}`,
      description: "An agent at the size cap.",
      instructions: '"\n'.repeat(16 * 1024),
      mode: "subagent",
    })),
  ],
  skippedAgents: [],
};

const PAGES = pageServers("https://cowork.example.com", ["apps-stub"]);

createServer((req, res) => {
  if (req.url !== "/mcp/helper") {
    res.writeHead(404, { "content-type": "application/json" });
    return res.end('{"error":"not_found"}');
  }
  if (req.method !== "POST") {
    res.writeHead(405, { "content-type": "application/json" });
    return res.end('{"error":"method_not_allowed"}');
  }
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
  req.on("end", () => {
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      body = undefined;
    }
    const reply = helperRpc(body, CATALOG, undefined, PAGES);
    res.writeHead(
      reply.status,
      reply.body === null ? {} : { "content-type": "application/json" },
    );
    res.end(reply.body === null ? "" : JSON.stringify(reply.body));
  });
}).listen(8081);
