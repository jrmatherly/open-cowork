import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { type Db, openDatabase } from "../db/connect.js";
import { migrate } from "../db/migrate.js";
import { sql, withTx } from "../db/tx.js";
import {
  dropDatabase,
  forEachEngine,
  freshDatabase,
  insert,
  testConfig,
  testEnv,
} from "../testing/index.js";
import {
  getPublished,
  getValidPublished,
  getVersion,
  listVersions,
  publish,
  saveDraft,
} from "./versions.js";

const ORG = testConfig.org.id;
const seedOrg = (db: Db) =>
  insert(db, "app.orgs", { id: ORG, slug: "cowork", name: "CoWork" });
const published = async (db: Db) =>
  (await listVersions(db, ORG))
    .filter((v) => v.published)
    .map((v) => v.version);

forEachEngine("org config versions", ({ db }) => {
  test("rollback republishes v1", async () => {
    await seedOrg(db);
    expect(await getPublished(db, ORG)).toBeNull();
    const { version: v1 } = await withTx(db, (t) =>
      saveDraft(t, ORG, { a: 1 }, "admin1"),
    );
    const { version: v2 } = await withTx(db, (t) =>
      saveDraft(t, ORG, { a: 2 }, "admin2"),
    );
    expect(await getVersion(db, ORG, v2)).toEqual({
      version: v2,
      config: { a: 2 },
    });
    expect(await getVersion(db, ORG, v2 + 1)).toBeNull();

    await withTx(db, (t) => publish(t, ORG, v1, "admin1"));
    await withTx(db, (t) => publish(t, ORG, v2, "admin2"));
    expect(await getPublished(db, ORG)).toEqual({
      version: v2,
      config: { a: 2 },
    });

    await withTx(db, (t) => publish(t, ORG, v1, "admin3"));
    expect(await getPublished(db, ORG)).toEqual({
      version: v1,
      config: { a: 1 },
    });
    expect(await published(db)).toEqual([v1]);
    const list = await listVersions(db, ORG);
    expect(list.map((v) => v.version)).toEqual([v2, v1]);
    expect(list[1]).toMatchObject({
      version: v1,
      published: true,
      createdBy: "admin1",
      publishedAt: expect.any(Date),
      createdAt: expect.any(Date),
    });
  });

  test("publish of an unknown version throws and changes nothing", async () => {
    const before = await getPublished(db, ORG);
    await expect(
      withTx(db, (t) => publish(t, ORG, 999_999, "admin1")),
    ).rejects.toThrow(/no version 999999/);
    expect(await getPublished(db, ORG)).toEqual(before);
  });
});

forEachEngine("valid published org config", ({ db }) => {
  const origin = "https://cowork.test";
  const publishCfg = (cfg: object) =>
    withTx(db, async (t) => {
      const { version } = await saveDraft(t, ORG, cfg, "admin1");
      await publish(t, ORG, version, "admin1");
      return version;
    });
  beforeAll(() => seedOrg(db));

  test("null with nothing published, the config when valid, config null when not", async () => {
    expect(await getValidPublished(db, ORG, { origin })).toBeNull();
    const good = await publishCfg({ model: "ocw-llms/m1" });
    expect(await getValidPublished(db, ORG, { origin })).toEqual({
      version: good,
      config: { model: "ocw-llms/m1" },
    });
    const bad = await publishCfg({ model: "ocw-llms/m1", plugin: ["evil"] });
    expect(await getValidPublished(db, ORG, { origin })).toEqual({
      version: bad,
      config: null,
    });
  });
});

const superUrl = testEnv("TEST_PG_URL");
describe.skipIf(!superUrl)("org config publish on postgres", () => {
  let url: string;
  let dbA: Db;
  let dbB: Db;
  // Set-up in hooks: creating and migrating a database outlasts the 5 s test timeout under a parallel run.
  beforeAll(async () => {
    url = await freshDatabase(superUrl as string);
    dbA = await openDatabase({ url });
    dbB = await openDatabase({ url });
    await migrate(dbA);
  });
  afterAll(async () => {
    try {
      await Promise.allSettled([dbA?.close(), dbB?.close()]);
    } finally {
      if (url !== undefined) await dropDatabase(superUrl as string, url);
    }
  });
  test("concurrent publishes queue: both succeed and the later one stays published", async () => {
    await seedOrg(dbA);
    const save = (n: number) =>
      withTx(dbA, (t) => saveDraft(t, ORG, { n }, "admin1"));
    const v0 = (await save(0)).version;
    await withTx(dbA, (t) => publish(t, ORG, v0, "admin1"));
    const [v1, v2] = [(await save(1)).version, (await save(2)).version];
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    let ready = () => {};
    const first = new Promise<void>((r) => {
      ready = r;
    });
    const a = withTx(dbA, async (t) => {
      await publish(t, ORG, v1, "a");
      ready();
      await held;
    });
    await first;
    const b = withTx(dbB, (t) => publish(t, ORG, v2, "b"));
    // Hold A until B is waiting on a lock, so B is the later publish.
    for (let i = 0; i < 200; i++) {
      const r = await sql<{ n: number }>`
          select count(*)::int as n from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`.execute(
        dbA.kysely,
      );
      if ((r.rows[0]?.n ?? 0) > 0) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    release();
    await Promise.all([a, b]);
    expect(await published(dbA)).toEqual([v2]);
  });
});
