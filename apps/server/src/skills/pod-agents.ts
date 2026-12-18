import type { OrgAgentConfig } from "@open-cowork/core";
import type { SkillCatalog } from "./catalog.js";

const CAP = 128 * 1024;
const maps = new WeakMap<
  SkillCatalog,
  Readonly<Record<string, OrgAgentConfig>>
>();

/** The catalogue's agents as config entries, in order, skipping any that would take the map over `CAP` UTF-8 bytes. Memoized per catalogue, so the drop line logs once per load. */
export function podAgentMap(
  catalog: SkillCatalog,
  log: (line: string) => void,
): Readonly<Record<string, OrgAgentConfig>> {
  const cached = maps.get(catalog);
  if (cached !== undefined) return cached;
  const map: Record<string, OrgAgentConfig> = {};
  const dropped: string[] = [];
  let bytes = 0;
  for (const a of catalog.agents) {
    const entry = {
      description: a.description,
      mode: a.mode,
      prompt: a.instructions,
    };
    const size = Buffer.byteLength(JSON.stringify({ [a.name]: entry }));
    if (bytes + size > CAP) {
      dropped.push(encodeURIComponent(a.name).slice(0, 64));
      continue;
    }
    bytes += size;
    map[a.name] = entry;
  }
  if (dropped.length > 0)
    log(
      `warn: org agents over 128 KiB for workspaces and the CLI: ${dropped.join(", ")}`,
    );
  maps.set(catalog, map);
  return map;
}
