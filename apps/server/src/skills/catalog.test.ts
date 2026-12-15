import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { expect, test } from "vitest";
import {
  capabilityOf,
  EMPTY_CATALOG,
  parseSkillArchive,
  SKILL_PLUGIN_NAME,
  SkillArchiveError,
  skillFileUrl,
} from "./catalog.js";

const commit = "0123456789abcdef0123456789abcdef01234567";
const pin = { commit, path: "skills" };
const TOP = `skills-${commit}`;

type Entry = { path: string; data?: string | Uint8Array; type?: string };

const sha256hex = (b: string | Uint8Array) =>
  createHash("sha256").update(b).digest("hex");

function block(name: string, size: number, type: string): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, "utf8");
  h.write("0000644\0", 100);
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  h.write(type, 156);
  h.write("ustar\0", 257);
  h.write("00", 263);
  return h;
}

function record(name: string, data: Uint8Array, type: string): Buffer[] {
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512);
  return [block(name, data.length, type), Buffer.from(data), pad];
}

/** A git-style archive: a pax global header naming the commit, then each entry under the top folder. */
function tarGz(entries: Entry[], archiveCommit = commit): Uint8Array {
  const comment = `comment=${archiveCommit}\n`;
  const paxLine = `${comment.length + 3} ${comment}`;
  const parts = [
    ...record("pax_global_header", Buffer.from(paxLine), "g"),
    ...entries.flatMap((e) =>
      record(
        `${TOP}/${e.path}`,
        typeof e.data === "string" || e.data === undefined
          ? Buffer.from(e.data ?? "")
          : e.data,
        e.type ?? "0",
      ),
    ),
    Buffer.alloc(1024),
  ];
  return gzipSync(Buffer.concat(parts));
}

const md = (description: string, body = "Body\n") =>
  `---\nname: x\ndescription: ${description}\n---\n${body}`;

const names = (entries: Entry[]) =>
  parseSkillArchive(tarGz(entries), pin).skills.map((s) => s.name);

test("parses_skills_under_the_pinned_path", () => {
  const alpha = md("Alpha does things");
  const cat = parseSkillArchive(
    tarGz([
      { path: "README.md", data: "top" },
      { path: "skills/alpha/SKILL.md", data: alpha },
      { path: "skills/alpha/refs/a.md", data: "abc" },
      { path: "skills/beta/SKILL.md", data: md("Beta") },
      { path: "other/gamma/SKILL.md", data: md("Gamma") },
    ]),
    pin,
  );
  expect(cat.skills.map((s) => s.name)).toEqual(["alpha", "beta"]);
  const [a] = cat.skills;
  expect(a?.digest).toBe(`sha256:${sha256hex(alpha)}`);
  expect(a?.size).toBe(Buffer.byteLength(alpha));
  expect(a?.url).toBe("skill://alpha/SKILL.md");
  expect(a?.capability).toBe("plugin:org-skills:alpha");
  expect(a?.description).toBe("Alpha does things");
  expect(a?.markdown).toBe(alpha);
  expect(a?.files).toEqual([
    {
      path: "refs/a.md",
      url: "skill://alpha/refs/a.md",
      size: 3,
      digest: `sha256:${sha256hex("abc")}`,
      bytes: new Uint8Array(Buffer.from("abc")),
    },
  ]);
  expect(cat.revision).toBe(commit);
});

test("a_parsed_catalog_names_its_plugin", () => {
  const cat = parseSkillArchive(
    tarGz([{ path: "skills/alpha/SKILL.md", data: md("A") }]),
    pin,
  );
  expect(cat.pluginName).toBe(SKILL_PLUGIN_NAME);
  expect(SKILL_PLUGIN_NAME).toBe("Org skills");
  expect(EMPTY_CATALOG).toEqual({
    revision: null,
    pluginName: SKILL_PLUGIN_NAME,
    skills: [],
  });
});

test("skips_a_skill_whose_folder_name_the_client_refuses", () => {
  expect(
    names([
      { path: "skills/My_Skill/SKILL.md", data: md("A") },
      { path: "skills/ok-skill/SKILL.md", data: md("B") },
      { path: `skills/${"a".repeat(65)}/SKILL.md`, data: md("C") },
    ]),
  ).toEqual(["ok-skill"]);
});

const descOf = (text: string) =>
  parseSkillArchive(tarGz([{ path: "skills/s/SKILL.md", data: text }]), pin)
    .skills[0]?.description;

test("cuts_a_description_to_1024_chars", () => {
  expect(descOf(md("d".repeat(2000)))).toBe("d".repeat(1024));
});

test("a_block_scalar_description_is_empty", () => {
  expect(descOf(md(">\n  folded\n  text"))).toBe("");
  expect(descOf(md("|\n  literal"))).toBe("");
});

test("a_quoted_description_loses_its_quotes", () => {
  expect(descOf(md('"Says: hi"'))).toBe("Says: hi");
  expect(descOf(md("'single'"))).toBe("single");
});

test("a_skill_with_no_frontmatter_has_an_empty_description", () => {
  for (const text of [
    "# Just markdown\n",
    "---\ndescription: open\nno end\n",
  ]) {
    const s = parseSkillArchive(
      tarGz([{ path: "skills/s/SKILL.md", data: text }]),
      pin,
    ).skills[0];
    expect(s?.description).toBe("");
    expect(s?.markdown).toBe(text);
  }
});

test("skips_a_skill_whose_SKILL_md_is_not_utf8", () => {
  expect(
    names([
      { path: "skills/bad/SKILL.md", data: new Uint8Array([0xff, 0xfe, 0]) },
      { path: "skills/ok-skill/SKILL.md", data: md("B") },
    ]),
  ).toEqual(["ok-skill"]);
});

test("keeps_a_bom_and_crlf_in_the_markdown", () => {
  const raw = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from("---\r\ndescription: Crlf skill\r\n---\r\nBody\r\n"),
  ]);
  const s = parseSkillArchive(
    tarGz([{ path: "skills/s/SKILL.md", data: raw }]),
    pin,
  ).skills[0];
  expect(s?.markdown.charCodeAt(0)).toBe(0xfeff);
  expect(s?.description).toBe("Crlf skill");
  expect(`sha256:${sha256hex(new TextEncoder().encode(s?.markdown))}`).toBe(
    s?.digest,
  );
});

test("ignores_links_and_parent_paths", () => {
  const cat = parseSkillArchive(
    tarGz([
      { path: "skills/alpha/SKILL.md", data: md("A") },
      { path: "skills/alpha/ok.md", data: "ok" },
      { path: "skills/alpha/sym.md", type: "2" },
      { path: "skills/alpha/hard.md", type: "1" },
      { path: "skills/linked/SKILL.md", type: "2" },
      { path: "skills/x/../evil/SKILL.md", data: md("E") },
      { path: "skills/alpha/../alpha/up.md", data: "up" },
    ]),
    pin,
  );
  expect(cat.skills.map((s) => s.name)).toEqual(["alpha"]);
  expect(cat.skills[0]?.files.map((f) => f.path)).toEqual(["ok.md"]);
});

test("a_skill_with_501_files_lists_none", () => {
  const files = Array.from({ length: 501 }, (_, i) => ({
    path: `skills/big/refs/f${i}.md`,
    data: "x",
  }));
  const cat = parseSkillArchive(
    tarGz([{ path: "skills/big/SKILL.md", data: md("Big") }, ...files]),
    pin,
  );
  expect(cat.skills.map((s) => s.name)).toEqual(["big"]);
  expect(cat.skills[0]?.files).toEqual([]);
});

test("keeps_the_first_150_skills_by_name", () => {
  const entries = Array.from({ length: 151 }, (_, i) => ({
    path: `skills/s${String(150 - i).padStart(3, "0")}/SKILL.md`,
    data: md("S"),
  }));
  const got = names(entries);
  expect(got).toHaveLength(150);
  expect(got[0]).toBe("s000");
  expect(got[149]).toBe("s149");
});

test("refuses_an_archive_for_another_commit", () => {
  const other = "f".repeat(40);
  expect(() =>
    parseSkillArchive(
      tarGz([{ path: "skills/a/SKILL.md", data: md("A") }], other),
      pin,
    ),
  ).toThrow(SkillArchiveError);
});

test("refuses_more_than_16_MiB_inflated", () => {
  const big = new Uint8Array(16 * 1024 * 1024 + 1);
  expect(() =>
    parseSkillArchive(tarGz([{ path: "skills/a/x.bin", data: big }]), pin),
  ).toThrow(SkillArchiveError);
  expect(() => parseSkillArchive(new Uint8Array([1, 2, 3]), pin)).toThrow(
    SkillArchiveError,
  );
});

test("refuses_a_tar_entry_with_a_bad_size_field", () => {
  // "-1000" once moved the read position by 0 bytes and looped for ever.
  for (const size of ["-1000", "-2000", "12x", "8"]) {
    const h = block(`${TOP}/skills/a/SKILL.md`, 0, "0");
    h.fill(0, 124, 136);
    h.write(size, 124);
    const tgz = gzipSync(Buffer.concat([h, Buffer.alloc(2048)]));
    expect(() => parseSkillArchive(tgz, pin), size).toThrow(SkillArchiveError);
  }
});

test("skill_archive_error_names_itself", () => {
  expect(new SkillArchiveError("x").name).toBe("SkillArchiveError");
});

test("urls_and_capabilities", () => {
  expect(skillFileUrl("tdd", "refs/a b.md")).toBe("skill://tdd/refs/a%20b.md");
  expect(capabilityOf("tdd")).toBe("plugin:org-skills:tdd");
});
