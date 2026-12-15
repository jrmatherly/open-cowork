import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";

export type SkillFile = {
  path: string;
  url: string;
  digest: string;
  size: number;
  bytes: Uint8Array;
};
export type OrgSkill = {
  name: string;
  capability: string;
  url: string;
  description: string;
  markdown: string;
  digest: string;
  size: number;
  files: readonly SkillFile[];
};
/** `skills` is sorted by name. */
export type SkillCatalog = {
  revision: string | null;
  pluginName: string;
  skills: readonly OrgSkill[];
};

export const SKILL_PLUGIN_ID = "org-skills";
export const SKILL_PLUGIN_NAME = "Org skills";
export const EMPTY_CATALOG: SkillCatalog = {
  revision: null,
  pluginName: SKILL_PLUGIN_NAME,
  skills: [],
};

export const capabilityOf = (name: string) =>
  `plugin:${SKILL_PLUGIN_ID}:${name}`;
export const skillUrl = (name: string) => `skill://${name}/SKILL.md`;
export const skillFileUrl = (name: string, path: string) =>
  `skill://${[name, ...path.split("/")].map(encodeURIComponent).join("/")}`;

export class SkillArchiveError extends Error {
  override name = "SkillArchiveError";
}

const MiB = 1024 * 1024;
const MAX_INFLATED = 16 * MiB;
const MAX_SKILLS = 150;
const MAX_SKILL_MD = 256 * 1024;
const MAX_FILES = 500;
const MAX_FILE = MiB;
const MAX_FILE_PATH = 255;
const MAX_DESCRIPTION = 1024;
// The client's schema refuses any other skill name.
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const latin = new TextDecoder("latin1");
const field = (h: Uint8Array, at: number, len: number) =>
  latin.decode(h.subarray(at, at + len)).replace(/\0.*$/s, "");
const utf8 = (b: Uint8Array) => new TextDecoder().decode(b);

/** `len key=value\n` records of a pax header. */
function paxRecords(body: Uint8Array): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of utf8(body).split("\n")) {
    const m = /^\d+ ([^=]+)=(.*)$/s.exec(line);
    if (m?.[1] !== undefined) out.set(m[1], m[2] ?? "");
  }
  return out;
}

/** Regular files of a ustar archive by path; links, directories and paths with a `..` segment are left out. */
function readTar(tar: Uint8Array, commit: string): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  let nextPath: string | undefined;
  for (let off = 0; off + 512 <= tar.length; ) {
    const h = tar.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    // Octal digits only: a negative size would stop the read position advancing.
    const sizeField = field(h, 124, 12).trim();
    if (!/^[0-7]*$/.test(sizeField))
      throw new SkillArchiveError("bad tar size field");
    const size = Number.parseInt(sizeField || "0", 8);
    if (off + 512 + size > tar.length)
      throw new SkillArchiveError("truncated tar entry");
    const body = tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    const type = field(h, 156, 1);
    if (type === "g") {
      const c = paxRecords(body).get("comment");
      if (c !== undefined && c !== commit)
        throw new SkillArchiveError("archive is for another commit");
      continue;
    }
    if (type === "x") {
      nextPath = paxRecords(body).get("path");
      continue;
    }
    const prefix = field(h, 345, 155);
    const path =
      nextPath ?? (prefix ? `${prefix}/${field(h, 0, 100)}` : field(h, 0, 100));
    nextPath = undefined;
    if (type !== "0" && type !== "") continue;
    if (path.split("/").includes("..")) continue;
    // A copy, so a kept file does not pin the whole inflated archive.
    files.set(path, new Uint8Array(body));
  }
  return files;
}

const digestOf = (b: Uint8Array) =>
  `sha256:${createHash("sha256").update(b).digest("hex")}`;

/** The frontmatter's single-line `description:`, unquoted; `""` for none or a block scalar. */
function descriptionOf(markdown: string): string {
  const lines = markdown.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0] !== "---") return "";
  const end = lines.indexOf("---", 1);
  if (end < 0) return "";
  for (const line of lines.slice(1, end)) {
    const m = /^description:(.*)$/.exec(line);
    if (m === null) continue;
    let v = (m[1] ?? "").trim();
    if (/^[|>]/.test(v)) return "";
    if (/^(["']).*\1$/s.test(v)) v = v.slice(1, -1);
    return v.slice(0, MAX_DESCRIPTION);
  }
  return "";
}

/** Parses the commit's `.tar.gz`; a skill is `<top folder>/<pin.path>/<name>/SKILL.md`. */
export function parseSkillArchive(
  tgz: Uint8Array,
  pin: { commit: string; path: string },
): SkillCatalog {
  let tar: Uint8Array;
  try {
    tar = gunzipSync(tgz, { maxOutputLength: MAX_INFLATED });
  } catch (e) {
    throw new SkillArchiveError(
      `archive does not inflate: ${e instanceof Error ? e.message : "error"}`,
    );
  }
  // Each skill folder's files by their path inside it.
  const byName = new Map<string, Map<string, Uint8Array>>();
  const root = `${pin.path}/`;
  for (const [full, bytes] of readTar(tar, pin.commit)) {
    const rel = full.slice(full.indexOf("/") + 1);
    if (!full.includes("/") || !rel.startsWith(root)) continue;
    const inRoot = rel.slice(root.length);
    const slash = inRoot.indexOf("/");
    if (slash <= 0) continue;
    const name = inRoot.slice(0, slash);
    const folder = byName.get(name) ?? new Map<string, Uint8Array>();
    folder.set(inRoot.slice(slash + 1), bytes);
    byName.set(name, folder);
  }
  const skills: OrgSkill[] = [];
  for (const name of [...byName.keys()].sort()) {
    if (skills.length === MAX_SKILLS) break;
    const folder = byName.get(name);
    const raw = folder?.get("SKILL.md");
    if (folder === undefined || raw === undefined) continue;
    if (!NAME.test(name) || name.length > 64 || raw.length > MAX_SKILL_MD)
      continue;
    let markdown: string;
    try {
      // ignoreBOM keeps a BOM, so the text re-encodes to the bytes the digest covers.
      markdown = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(raw);
    } catch {
      continue;
    }
    const others = [...folder].filter(([p]) => p !== "SKILL.md");
    const capped =
      others.length > MAX_FILES ||
      others.some(([p, b]) => b.length > MAX_FILE || p.length > MAX_FILE_PATH);
    const files = capped
      ? []
      : others
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([path, bytes]) => ({
            path,
            url: skillFileUrl(name, path),
            digest: digestOf(bytes),
            size: bytes.length,
            bytes,
          }));
    skills.push({
      name,
      capability: capabilityOf(name),
      url: skillUrl(name),
      description: descriptionOf(markdown),
      markdown,
      digest: digestOf(raw),
      size: raw.length,
      files,
    });
  }
  return { revision: pin.commit, pluginName: SKILL_PLUGIN_NAME, skills };
}
