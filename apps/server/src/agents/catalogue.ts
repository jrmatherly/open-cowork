import type { ServerDeps } from "../deps.js";
import { BLOCK_BACKEND_SCOPE } from "../mcp/cedar/compile.js";
import { grantableBackends } from "../mcp/policy/versions.js";
import { inSession } from "../mcp/session.js";
import {
  MCP_SCOPES,
  MCP_TOOLS_URL,
  mintMcpToken,
  revokeMcpToken,
} from "../mcp/tokens.js";
import type { SkillCatalog } from "../skills/catalog.js";
import { orgSkills } from "../skills/current.js";
import { agentBlockScopes } from "./tool-scopes.js";
import type { AgentRow } from "./view.js";

export type ReachableTool = { name: string; write: boolean };
type Access = "allow" | "ask" | "block";

const CACHE_MS = 60_000;
const TOKEN_TTL_MS = 60_000;
const MAX_PAGES = 20;
// The client's tool name limit; one longer name would fail its parse of the whole catalogue.
const TOOL_MAX = 128;
// Its skill description limit, for the same reason; ours go to 1,024.
const SKILL_DESCRIPTION_MAX = 500;
/** The catalogue's principal is `automation:catalogue:<userId>`: an automation, so D18 applies, but no agent, so no block scope hides a tool. */
export const CATALOGUE_SUBJECT = "catalogue:";

const accessOf = (v: unknown): Access | null =>
  v === "allow" || v === "ask" || v === "block" ? v : null;
const field = (o: unknown, k: string): unknown =>
  typeof o === "object" && o !== null
    ? (o as Record<string, unknown>)[k]
    : undefined;

/** `tools/list` through vMCP, every page; what failed when it can't be read. */
export async function reachableTools(
  url: string,
  bearer: string,
  fetchImpl: typeof fetch,
): Promise<ReachableTool[] | { error: string }> {
  try {
    const read = await inSession(
      url,
      bearer,
      fetchImpl,
      "open-cowork-tool-catalogue",
      async (rpc) => {
        const out: ReachableTool[] = [];
        let cursor: unknown;
        for (let page = 0; page < MAX_PAGES; page++) {
          const reply = await rpc(
            page + 2,
            "tools/list",
            cursor === undefined ? {} : { cursor },
          );
          const tools = field(field(reply, "result"), "tools");
          if (!Array.isArray(tools)) return { error: "list_failed" };
          for (const t of tools) {
            const name = field(t, "name");
            if (typeof name === "string")
              out.push({
                name,
                write: field(field(t, "annotations"), "readOnlyHint") !== true,
              });
          }
          cursor = field(field(reply, "result"), "nextCursor");
          if (typeof cursor !== "string") return out;
        }
        return { error: "too_many_pages" };
      },
    );
    return typeof read === "string" ? { error: read } : read;
  } catch (e) {
    return { error: e instanceof SyntaxError ? "not_json" : "network" };
  }
}

/**
 * B6: the backends among `tools` as connections, each tool split off by the
 * longest backend prefix (composites have none and are left out). What is
 * blocked comes from the agent's block scopes, the same ones its tokens carry.
 */
export function toolCatalogue(
  tools: ReachableTool[],
  backends: string[],
  policy: unknown,
  blocks: string[],
) {
  const blocked = new Set(blocks);
  const longestFirst = [...backends].sort((a, b) => b.length - a.length);
  const byBackend = new Map<string, ReachableTool[]>();
  for (const t of tools) {
    const b = longestFirst.find((k) => t.name.startsWith(`${k}_`));
    const name = t.name.slice((b ?? "").length + 1);
    if (b === undefined || name.length > TOOL_MAX) continue;
    const list = byBackend.get(b) ?? [];
    list.push({ name, write: t.write });
    byBackend.set(b, list);
  }
  const chosen = field(policy, "tools");
  return {
    connections: [...byBackend.keys()].sort().map((b) => {
      const off = blocked.has(`${BLOCK_BACKEND_SCOPE}${b}`);
      return {
        connectionId: b,
        name: b,
        available: true,
        blocked: off,
        onlyChosenTools: false,
        lockedByOrganization: false,
        sharedLogin: null,
        canShareLogin: false,
        tools: (byBackend.get(b) ?? [])
          .sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))
          .map((t) => ({
            name: t.name,
            title: t.name,
            write: t.write,
            access: off || blocked.has(`${b}_${t.name}`) ? "block" : "allow",
            chosen: accessOf(field(field(chosen, b), t.name)),
            lockedByOrganization: false,
            organizationRule: null,
          })),
      };
    }),
  };
}

/** The client's PersonalAgentSkill: every organization skill, on unless its name is in `off`. */
export const skillsOf = (catalog: SkillCatalog, off: readonly string[]) =>
  catalog.skills.map((s) => ({
    id: s.name,
    capability: s.capability,
    name: s.name,
    title: s.name,
    description: s.description.slice(0, SKILL_DESCRIPTION_MAX),
    granted: !off.includes(s.name),
  }));

type CatalogueDeps = Pick<
  ServerDeps,
  "db" | "config" | "fetch" | "log" | "now" | "skills"
>;

/**
 * `GET /v1/personal-agents/:id/tools`: what the caller's automations reach,
 * listed by vMCP for a token that lives a minute and is revoked after the one
 * list, cached a minute per caller. The policy is read on every call, so a
 * saved change shows at once. When vMCP can't be read it answers the last
 * list it had, or none.
 */
export function agentToolCatalogue(deps: CatalogueDeps) {
  const cache = new Map<string, { at: number; tools: ReachableTool[] }>();

  async function reach(userId: string): Promise<ReachableTool[]> {
    if (deps.config.mcp === undefined) return [];
    const hit = cache.get(userId);
    if (hit !== undefined && deps.now() - hit.at < CACHE_MS) return hit.tools;
    const at = deps.now();
    const minted = await mintMcpToken(deps.db, {
      userId,
      clientKind: "automation",
      subjectRef: `${CATALOGUE_SUBJECT}${userId}`,
      scopes: [...MCP_SCOPES],
      now: new Date(at),
      ttlMs: TOKEN_TTL_MS,
    });
    let read: Awaited<ReturnType<typeof reachableTools>>;
    try {
      read = await reachableTools(
        MCP_TOOLS_URL(deps.config.publicUrl),
        minted.token,
        deps.fetch ?? fetch,
      );
    } finally {
      await revokeMcpToken(deps.db, minted.tokenId, new Date(deps.now()));
    }
    if (!Array.isArray(read)) {
      deps.log(`warn: agent_tools vmcp ${read.error}`);
      return hit?.tools ?? [];
    }
    cache.set(userId, { at, tools: read });
    return read;
  }

  return async (
    agent: Pick<AgentRow, "id" | "tool_policy" | "skills_off">,
    userId: string,
  ) => {
    const backends = [...(await grantableBackends(deps.db))];
    const [tools, blocks] = await Promise.all([
      reach(userId),
      agentBlockScopes(deps.db, `automation:${agent.id}`, backends),
    ]);
    return {
      ...toolCatalogue(tools, backends, agent.tool_policy, blocks),
      skills: skillsOf(orgSkills(deps), agent.skills_off),
    };
  };
}
