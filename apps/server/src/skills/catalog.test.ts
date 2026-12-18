import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { expect, test } from "vitest";
import {
  agentObjectId,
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
    agents: [],
    skippedAgents: [],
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

const agentsOf = (files: Record<string, string | Uint8Array>) =>
  parseSkillArchive(
    tarGz(
      Object.entries(files).map(([name, data]) => ({
        path: `agents/${name}`,
        data,
      })),
    ),
    pin,
  );
/** Why `a.md` with this text is skipped; `undefined` when it is served. */
const skipOf = (text: string) => {
  const cat = agentsOf({ "a.md": text });
  expect(cat.agents.length + cat.skippedAgents.length).toBe(1);
  return cat.skippedAgents[0]?.reason;
};

test("parses_agents_beside_the_skills", () => {
  const alpha = { path: "skills/alpha/SKILL.md", data: md("Alpha") };
  const cat = parseSkillArchive(
    tarGz([
      alpha,
      {
        path: "agents/code-review.md",
        data: "---\ndescription: Reviews diffs.\nmode: subagent\n---\nReview the diff.\n",
      },
    ]),
    pin,
  );
  expect(cat.agents).toEqual([
    {
      name: "code-review",
      configObjectId: "cob_codereview",
      description: "Reviews diffs.",
      instructions: "Review the diff.",
      mode: "subagent",
    },
  ]);
  expect(cat.skippedAgents).toEqual([]);
  expect(cat.skills).toEqual(parseSkillArchive(tarGz([alpha]), pin).skills);
});

test("an_agent_without_frontmatter_is_mode_all", () => {
  expect(agentsOf({ "a.md": "\nBe brief.\n\n---\nAlways.\n" }).agents).toEqual([
    {
      name: "a",
      configObjectId: "cob_a",
      description: "",
      instructions: "Be brief.\n\n---\nAlways.",
      mode: "all",
    },
  ]);
});

test("crlf_and_bom_frontmatter_parse", () => {
  const [a] = agentsOf({
    "a.md":
      "\uFEFF---\r\ndescription: 'Crlf'\r\nmode: primary\r\n---\r\nOne\r\nTwo\r\n",
  }).agents;
  expect(a).toMatchObject({
    description: "Crlf",
    mode: "primary",
    instructions: "One\r\nTwo",
  });
});

test("skips_each_bad_agent_and_keeps_the_rest", () => {
  const cat = agentsOf({
    "Bad_Name.md": "x",
    "helper.md": "---\nmode: helper\n---\nx",
    "blank.md": "---\ndescription: d\n---\n\n",
    "big.md": "x".repeat(32 * 1024 + 1),
    "bytes.md": new Uint8Array([0xff, 0xfe, 0]),
    "ok.md": "x".repeat(32 * 1024),
  });
  expect(cat.agents.map((a) => a.name)).toEqual(["ok"]);
  expect(cat.skippedAgents).toEqual([
    { name: "Bad_Name", reason: "name" },
    { name: "big", reason: "too_large" },
    { name: "blank", reason: "empty" },
    { name: "bytes", reason: "not_utf8" },
    { name: "helper", reason: "mode" },
  ]);
});

test("skips_an_agent_whose_name_is_over_64_chars", () => {
  // A pax path, because a ustar name field holds only 100 bytes.
  const long = (stem: string): Entry[] => [
    { path: "pax", type: "x", data: `1 path=${TOP}/agents/${stem}.md\n` },
    { path: "short", data: "x" },
  ];
  const cat = parseSkillArchive(
    tarGz([...long("a".repeat(64)), ...long("b".repeat(65))]),
    pin,
  );
  expect(cat.agents.map((a) => a.name)).toEqual(["a".repeat(64)]);
  expect(cat.skippedAgents).toEqual([{ name: "b".repeat(65), reason: "name" }]);
});

test("skips_an_agent_that_restricts_tools_or_permissions", () => {
  for (const line of [
    "tools: {bash: false}",
    "tools:\n  bash: false",
    "permission: {edit: deny}",
    "permissions: []",
    "permissions:\n- deny",
    "disable: true",
    "disabled: true",
    '"permissions": []',
    "'permissions': []",
    "permissions : []",
    "permissions\t: []",
  ])
    for (const fm of [line, `description: d\n${line}`, `${line}\nmode: bad`])
      expect(skipOf(`---\n${fm}\n---\nReview.\n`), fm).toBe("unsupported_key");
  expect(skipOf("---\nmodel: some/model\n---\nReview.\n")).toBeUndefined();
});

test("never_serves_a_restriction_however_it_is_written", () => {
  for (const fm of [
    "description: d\n  permission: {edit: deny}",
    "description: d\n\t'tools' : {}",
    // A lost line break: OpenCode's parser reads a second key after a closed value.
    'description: "Reviews diffs." permission: {edit: deny}',
    "description: 'Reviews diffs.' tools: {bash: false}",
    "tags: [a, b] permission: {edit: deny}",
    "model: {a: b} tools: {bash: false}",
    "{tools: {bash: false}}",
    "  description: d\n  tools: {}",
    "? tools\n: {}",
    "? [tools]\n: {bash: false}",
    "description: d\n!!binary dG9vbHM=: {bash: false}",
    '"tool\\x73": {}',
    "description: d\n\t!!str tools: {}",
    "description: d\n\t? permission\n\t: {edit: deny}",
    "<<: {permission: {edit: deny}}",
    "base: &b {tools: {}}\n<<: *b",
    "permission\u00a0: !!str y: [a]",
    "\u00a0tools: {}",
    "\uFEFF#x: 'd' permission: {edit: deny}\nmodel: m",
    "model: m\n---x\ntools: {}",
    "model: m\rtools: {}",
    "# note\rtools: {}",
    "\r---permission: {edit: deny}\n",
  ])
    expect(skipOf(`---\n${fm}\n---\nx`), JSON.stringify(fm)).toMatch(
      /^(frontmatter|unsupported_key)$/,
    );
  for (const text of ["---yaml\ntools: {}\n---\nx", "\n---\ntools: {}\n---\nx"])
    expect(skipOf(text), JSON.stringify(text)).toBe("frontmatter");
});

test("reads_mode_and_description_as_yaml", () => {
  for (const line of [
    "mode: primary",
    '"mode": primary',
    "mode : 'primary'",
    "mode: primary # note",
  ])
    expect(agentsOf({ "a.md": `---\n${line}\n---\nx` }).agents[0]?.mode).toBe(
      "primary",
    );
  for (const line of ["mode:", "mode: [primary]", "mode: Primary"])
    expect(skipOf(`---\n${line}\n---\nx`), line).toBe("mode");
  for (const [line, want] of [
    ['description: "a: b" # c', "a: b"],
    ["description: >\n  folded\n  text", "folded text"],
    ["description: 7", ""],
  ])
    expect(
      agentsOf({ "a.md": `---\n${line}\ntags:\n- a\n---\nx` }).agents[0]
        ?.description,
      line,
    ).toBe(want);
});

test("skips_an_agent_whose_frontmatter_never_closes", () => {
  expect(skipOf("---\ntools: {}\nReview.\n")).toBe("frontmatter");
});

test("skips_frontmatter_that_is_not_a_yaml_mapping", () => {
  for (const fm of ["- a", "just text", "description: a: b"])
    expect(skipOf(`---\n${fm}\n---\nx`), fm).toBe("frontmatter");
});

test("accepts_trailing_spaces_on_the_frontmatter_fences", () => {
  expect(
    agentsOf({ "a.md": "---  \ndescription: d\n--- \t\nx" }).agents[0],
  ).toMatchObject({ description: "d", instructions: "x" });
  expect(skipOf("---  \npermissions: []\n---  \nx")).toBe("unsupported_key");
  expect(
    agentsOf({ "a.md": "---\n---\nx\n---\ny" }).agents[0]?.instructions,
  ).toBe("x\n---\ny");
});

test("keeps_the_first_of_two_names_with_one_id", () => {
  for (let i = 0; i < 2; i++) {
    const cat = agentsOf({ "codereview.md": "b", "code-review.md": "a" });
    expect(cat.agents.map((a) => a.name)).toEqual(["code-review"]);
    expect(cat.skippedAgents).toEqual([
      { name: "codereview", reason: "id_collision" },
    ]);
  }
});

test("keeps_the_first_32_agents_by_name", () => {
  const cat = agentsOf(
    Object.fromEntries(
      Array.from({ length: 33 }, (_, i) => [
        `a${String(32 - i).padStart(2, "0")}.md`,
        "x",
      ]),
    ),
  );
  expect(cat.agents).toHaveLength(32);
  expect(cat.agents[0]?.name).toBe("a00");
  expect(cat.agents[31]?.name).toBe("a31");
  expect(cat.skippedAgents).toEqual([{ name: "a32", reason: "over_limit" }]);
});

test("ignores_files_below_agents_subfolders", () => {
  const cat = agentsOf({ "team/a.md": "x", "notes.txt": "x" });
  expect(cat.agents).toEqual([]);
  expect(cat.skippedAgents).toEqual([]);
});

test("a_repo_without_agents_has_none", () => {
  const cat = parseSkillArchive(
    tarGz([{ path: "skills/alpha/SKILL.md", data: md("A") }]),
    pin,
  );
  expect(cat.agents).toEqual([]);
  expect(cat.skippedAgents).toEqual([]);
});

test("an_agent_object_id_has_no_hyphens", () => {
  expect(agentObjectId("a-b-c")).toBe("cob_abc");
});

test("skips_agents_with_built_in_names_or_substitutions", () => {
  const cat = agentsOf({
    "build.md": "Build things.",
    "openwork-helper.md": "Help.",
    "leaky.md": "Read {file:/etc/hosts}",
    "env.md": '---\ndescription: "{env:X}"\n---\nBody',
    "keyed.md": `Use key sk-${"a".repeat(24)}`,
    "openwork.md": "Help.",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell variable in the instructions.
    "ok.md": "Use ${HOME} in scripts",
  });
  expect(cat.agents.map((a) => a.name)).toEqual(["ok"]);
  expect(cat.skippedAgents).toEqual([
    { name: "build", reason: "reserved_name" },
    { name: "env", reason: "substitution" },
    { name: "keyed", reason: "substitution" },
    { name: "leaky", reason: "substitution" },
    { name: "openwork", reason: "reserved_name" },
    { name: "openwork-helper", reason: "reserved_name" },
  ]);
});
