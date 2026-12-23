import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { AGENT_PLUGIN_JS } from "./plugin.js";

type Plugin = { setup: (ctx: object) => Promise<void> };
type File = { data: string; mime: string };

let plugin: Plugin;
let dir: string;
let path: string;

beforeAll(async () => {
  // The pod's OpenCode runs on Bun. Node's SQLite answers the same calls.
  const js = AGENT_PLUGIN_JS.replace(
    '{ Database } = await import("bun:sqlite")',
    '{ DatabaseSync: Database } = await import("node:sqlite")',
  );
  expect(js).toContain("node:sqlite");
  plugin = (
    await import(
      `data:text/javascript;base64,${Buffer.from(js).toString("base64")}`
    )
  ).default;
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agent-plugin-"));
  path = join(dir, "opencode.db");
  vi.stubEnv("OPENCODE_DB", path);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function withDb<T>(use: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path);
  try {
    return use(db);
  } finally {
    db.close();
  }
}

const SCHEMA =
  "create table session_message (id text primary key, session_id text, type text, seq integer, data text)";
const image = (data: string): File => ({ data, mime: "image/png" });
const images = (name: string, n: number) =>
  Array.from({ length: n }, (_, i) => image(`${name}${i}`));

function add(id: string, seq: number, data: object | string, session = "s1") {
  withDb((db) =>
    db
      .prepare("insert into session_message values (?, ?, 'user', ?, ?)")
      .run(
        id,
        session,
        seq,
        typeof data === "string" ? data : JSON.stringify(data),
      ),
  );
}

const stored = () =>
  withDb((db) =>
    db.prepare("select id, data from session_message order by seq, id").all(),
  );

/** One start of a turn's OpenCode: the number of tools it got. */
async function start(options: { keepImages?: number } = {}) {
  let tools = 0;
  await plugin.setup({
    options: { session: "s1", ...options },
    tool: {
      transform: async (cb: (t: object) => void) => cb({ add: () => tools++ }),
    },
  });
  return tools;
}

test("a_session_keeps_its_newest_16_images", async () => {
  withDb((db) => db.exec(SCHEMA));
  const doc = { data: "d", mime: "text/plain" };
  add("other", 1, { text: "theirs", files: images("x", 20) }, "s2");
  add("mixed", 2, { text: "both", files: [...images("m", 2), doc] });
  add("doc", 3, { text: "a file", files: [doc] });
  add("old", 4, { time: { created: 1 }, text: "old", files: images("o", 1) });
  add("plain", 5, { text: "no files" });
  // 13 + 3: the last that fits.
  add("edge", 6, { text: "edge", files: images("e", 3) });
  for (let n = 0; n < 3; n++)
    add(`new${n}`, 7 + n, { text: "new", files: images(`n${n}`, 4) });
  add("newest", 10, { text: "one", files: images("z", 1) });
  const before = new Map(stored().map((r) => [r.id, r.data]));

  expect(await start()).toBe(4);
  const after = stored();
  const changed = after.filter((r) => r.data !== before.get(r.id));
  expect(changed.map((r) => [r.id, JSON.parse(String(r.data))])).toEqual([
    [
      "mixed",
      {
        text: "both\n[Older images removed from this chat: 2]",
        files: [doc],
      },
    ],
    [
      "old",
      {
        time: { created: 1 },
        text: "old\n[Older images removed from this chat: 1]",
      },
    ],
  ]);

  await start();
  expect(stored()).toEqual(after);
});

const full = (messages: number) => {
  withDb((db) => db.exec(SCHEMA));
  for (let n = 0; n < messages; n++)
    add(`m${n}`, n, { text: `t${n}`, files: images(`i${n}`, 4) });
};

test("a_session_told_to_keep_none_loses_every_image", async () => {
  full(2);
  add("plain", 5, { text: "no files" });
  expect(await start({ keepImages: 0 })).toBe(4);
  expect(stored().map((r) => JSON.parse(String(r.data)))).toEqual([
    { text: "t0\n[Older images removed from this chat: 4]" },
    { text: "t1\n[Older images removed from this chat: 4]" },
    { text: "no files" },
  ]);
});

let held: DatabaseSync | undefined;

test.each<[string, () => void]>([
  ["no database", () => {}],
  ["no table", () => withDb((db) => db.exec("create table other (id text)"))],
  [
    "no column",
    () =>
      withDb((db) =>
        db.exec("create table session_message (id text, seq integer)"),
      ),
  ],
  [
    "bad JSON",
    () => {
      full(5);
      add("bad", 9, '{"files": [secret');
    },
  ],
  [
    "a write that fails half way",
    () => {
      full(8);
      withDb((db) =>
        db.exec(
          "create trigger no before update on session_message when old.id = 'm0' begin select raise(abort, 'secret'); end",
        ),
      );
    },
  ],
  [
    "a locked database",
    () => {
      full(5);
      held = new DatabaseSync(path);
      held.exec("begin immediate");
    },
  ],
])("a_turn_starts_as_it_is_with_%s", async (_, prepare) => {
  prepare();
  const rows = () => {
    try {
      return stored();
    } catch {
      return "none";
    }
  };
  const before = rows();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(await start()).toBe(4);
  } finally {
    held?.close();
    held = undefined;
  }
  expect(warn).toHaveBeenCalledTimes(1);
  expect(String(warn.mock.calls[0])).not.toMatch(/secret|data/);
  expect(rows()).toEqual(before);
  // Nothing of the clean-up still holds the database.
  withDb((db) => db.exec("begin immediate; commit"));
});
