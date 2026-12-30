import { randomUUID } from "node:crypto";
import { type ComputerAccessReport, decide } from "@open-cowork/contract";
import type { Hono } from "hono";
import { beforeEach, expect, test } from "vitest";
import type { AppEnv, ServerDeps } from "../deps.js";
import { createApp } from "../http/app.js";
import type { Principal } from "../http/principal.js";
import { seedComputer } from "../testing/computers.js";
import { seedUser, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine } from "../testing/kit.js";
import {
  accessOf,
  asComputer,
  policyFor,
  reportAccess,
  secretFolder,
  TARGET_LIVE_MS,
  targetLive,
  usableGrant,
} from "./access.js";
import { computerOf, disconnectComputer, removeComputer } from "./registry.js";
import type { ComputerCaller } from "./routes.js";

const FOLDERS = ["/Users/a/Projects", "/Users/a/notes"];

test.each([
  "/Users/a/.ssh",
  "/Users/a/.ssh/keys",
  "/Users/a/.aws",
  "/home/a/.gnupg",
  "/Users/a/Library/Keychains",
  "/Users/a/Library/Keychains/x",
  "/Users/a/Library",
  "/home/a/Library",
  "/Users/a",
  "/home/a",
  "/Users",
  "/home",
  // A Mac's file system ignores case.
  "/Users/a/.SSH",
  "/users/a/library",
  "/Users/a/.\u017fsh",
  // The same folders by their other name.
  "/System/Volumes/Data",
  "/System/Volumes/Data/Users/a",
  "/System/Volumes/Data/Users/a/Library",
  "/System",
  "/System/Volumes",
  "/private",
  "/var/root",
  "/private/var",
  "/private/var/root",
  "/private/var/root/Library",
  "/System/Volumes/Data/private/var/root",
])("secret_folders: %s is refused", (folder) => {
  expect(secretFolder(["/Users/a/Projects", folder])).toBe(folder);
});

test.each([
  "/Users/a/Projects",
  "/Users/a/ssh",
  "/Users/a/Library/Application Support/x",
  "/Users/a/.sshx",
  "/private/tmp",
  "/var/www",
  "/Users/Shared",
  "/Users/a/Projects/home",
  "/Volumes/Data/Library",
  "/System/Volumes/Data/Users/a/Projects",
])("secret_folders: %s is allowed", (folder) => {
  expect(secretFolder([folder])).toBeNull();
});

forEachServerEngine("computer access", ({ db, deps: kit, config }) => {
  let deps: ServerDeps;
  let app: Hono<AppEnv>;
  let target: Awaited<ReturnType<typeof seedComputer>>;
  let source: Awaited<ReturnType<typeof seedComputer>>;

  const seed = (userId = U1) => seedComputer({ deps, app }, userId);
  const caller = async (
    of: { id: string; runnerId: string; runnerRef: string },
    userId = U1,
  ): Promise<ComputerCaller> => ({
    runnerId: of.runnerId,
    runnerRef: of.runnerRef,
    sessionId: randomUUID(),
    userId,
    capabilities: [],
    tokenSha256: Buffer.alloc(32),
    heldOnly: false,
    computer: await computerOf(deps, userId, of.id),
  });
  const from = (
    id: string,
    folders = FOLDERS,
    writableFolders: string[] = [],
  ) => ({
    source: { kind: "computer" as const, id },
    folders,
    writableFolders,
  });
  const report = async (
    grants: ComputerAccessReport["grants"],
    choice: ComputerAccessReport["choice"] = "allow",
  ) => reportAccess(deps, await caller(target), { choice, grants });
  const stored = () =>
    db.kysely
      .selectFrom("app.computer_grants")
      .select(["target_id", "source_id", "folders", "writable_folders"])
      .execute();
  const changes = async () =>
    (
      await db.kysely
        .selectFrom("app.audit_log")
        .select("after")
        .where("action", "=", "computer.access_changed")
        .where("target_id", "=", target.id)
        .orderBy("seq")
        .execute()
    ).map((r) => r.after);
  const disconnect = (id: string) =>
    disconnectComputer(
      deps,
      { userId: U1, sessionId: "another" } as Principal,
      id,
    );

  beforeEach(async () => {
    deps = {
      ...kit,
      config: { ...config, desktopRunners: true, computers: true },
    };
    app = createApp(deps);
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    await seedUser(db, U2);
    target = await seed();
    source = await seed();
  });

  test("a_report_keeps_only_same_member_live_computers", async () => {
    const theirs = await seed(U2);
    const gone = await seed();
    await removeComputer(deps, U1, gone.id);
    await report([
      from(source.id, FOLDERS, [FOLDERS[0] as string]),
      // The Cloud chats source, with its 33rd folder.
      {
        ...from("rdv_00000000000000000000000000"),
        folders: ["/shared", ...FOLDERS],
      },
      { ...from(""), source: { kind: "workbot" } },
      { ...from(""), source: { kind: "owner" } },
      from(theirs.id),
      from(gone.id),
      from(randomUUID()),
      from("x"),
      from(target.id),
    ]);
    expect(await stored()).toEqual([
      {
        target_id: target.id,
        source_id: source.id,
        folders: FOLDERS,
        writable_folders: [FOLDERS[0]],
      },
    ]);
    expect(await changes()).toEqual([
      {
        choice: "allow",
        sources: [source.id],
        folders: 2,
        writableFolders: 1,
        dropped: 8,
      },
    ]);
  });

  test("a_report_naming_one_source_twice_stores_one_grant", async () => {
    await report([
      from(source.id, ["/Users/a/old"]),
      from(source.id.toUpperCase(), FOLDERS),
    ]);
    expect(await stored()).toMatchObject([{ folders: FOLDERS }]);
  });

  test("two_macs_that_name_each_other_at_once_both_get_their_grants", async () => {
    const [a, b] = [await caller(target), await caller(source)];
    for (let i = 0; i < 10; i++) {
      await Promise.all([
        reportAccess(deps, a, {
          choice: "allow",
          grants: [from(source.id, [`/Users/a/x${i}`])],
        }),
        reportAccess(deps, b, {
          choice: "allow",
          grants: [from(target.id, [`/Users/a/y${i}`])],
        }),
      ]);
      expect(await stored()).toHaveLength(2);
    }
  });

  test("a_new_report_replaces_the_grants", async () => {
    const other = await seed();
    await report([from(source.id)]);
    await report([from(other.id, ["/Users/a/x"])]);
    expect(await stored()).toMatchObject([
      { source_id: other.id, folders: ["/Users/a/x"] },
    ]);
  });

  test("choice_off_removes_every_grant", async () => {
    await report([from(source.id)]);
    await report([from(source.id)], "off");
    expect(await stored()).toEqual([]);
    expect((await computerOf(deps, U1, target.id)).accessChoice).toBe("off");
  });

  test("an_identical_report_writes_no_audit_row_and_a_changed_one_writes_one_with_counts_only", async () => {
    const other = await seed();
    await report([from(source.id), from(other.id)]);
    await report([from(other.id), from(source.id)]);
    expect(await changes()).toHaveLength(1);
    await report([from(source.id, FOLDERS, FOLDERS), from(other.id)]);
    await report([from(source.id, FOLDERS, FOLDERS)]);
    await report([], "off");
    const rows = await changes();
    expect(rows).toHaveLength(4);
    expect(JSON.stringify(rows)).not.toContain("/");
  });

  test("a_disconnected_source_reads_revoked_and_is_not_usable", async () => {
    await report([from(source.id)]);
    const at = await caller(target);
    expect(await usableGrant(db.kysely, at.computer, source.id)).toEqual({
      folders: FOLDERS,
      writableFolders: [],
    });
    await disconnect(source.id);
    expect(await accessOf(deps, at)).toEqual({
      organizationAllows: true,
      choice: "allow",
      grants: [
        { ...from(source.id), revokedAt: new Date(deps.now()).toISOString() },
      ],
    });
    expect(await usableGrant(db.kysely, at.computer, source.id)).toBeNull();
    expect((await policyFor(db.kysely, at.computer)).grants).toEqual([]);
  });

  test("a_removed_source_has_no_grant", async () => {
    await report([from(source.id)]);
    await removeComputer(deps, U1, source.id);
    // As a report under way during the removal leaves it.
    await db.kysely
      .insertInto("app.computer_grants")
      .values({
        user_id: U1,
        target_id: target.id,
        source_id: source.id,
        folders: FOLDERS,
        writable_folders: [],
        reported_at: new Date(deps.now()),
      })
      .execute();
    const at = await caller(target);
    expect((await accessOf(deps, at)).grants).toEqual([]);
    expect(await usableGrant(db.kysely, at.computer, source.id)).toBeNull();
  });

  test("a_report_from_a_computer_removed_meanwhile_is_refused", async () => {
    const at = await caller(target);
    await removeComputer(deps, U1, target.id);
    await expect(
      reportAccess(deps, at, { choice: "allow", grants: [from(source.id)] }),
    ).rejects.toMatchObject({ status: 404, code: "computer_not_found" });
    expect(await stored()).toEqual([]);
  });

  test("the_policy_makes_decide_allow_exactly_the_granted_source", async () => {
    const other = await seed();
    await report([from(source.id, FOLDERS, [FOLDERS[0] as string])]);
    const { computer } = await caller(target);
    const policy = await policyFor(db.kysely, computer);
    const as = async (id: string) =>
      asComputer(await computerOf(deps, U1, id), true);
    const to = asComputer(computer, true);
    expect(
      decide(await as(source.id), to, { type: "list" }, policy),
    ).toMatchObject({
      outcome: "allow",
      route: "checked",
      scope: { folders: FOLDERS, writableFolders: [FOLDERS[0]] },
    });
    expect(
      decide(await as(other.id), to, { type: "list" }, policy),
    ).toMatchObject({ outcome: "refuse", code: "source_not_allowed" });
  });

  test("a_target_is_live_while_it_polls_or_runs_a_command", async () => {
    const now = deps.now();
    const live = async () =>
      targetLive(db.kysely, await computerOf(deps, U1, target.id), now);
    const polled = (ago: number) =>
      db.kysely
        .updateTable("app.computers")
        .set({ last_poll_at: new Date(now - ago) })
        .where("id", "=", target.id)
        .execute();
    expect(await live()).toBe(false);
    await polled(TARGET_LIVE_MS);
    expect(await live()).toBe(true);
    await polled(TARGET_LIVE_MS + 1);
    expect(await live()).toBe(false);

    const { id } = await db.kysely
      .insertInto("app.computer_commands")
      .values({
        user_id: U1,
        source_id: source.id,
        target_id: target.id,
        status: "claimed",
        tool: "shell",
        run_budget_ms: 120_000,
        created_at: new Date(now),
        pickup_deadline: new Date(now),
        run_deadline: new Date(now + 1),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    expect(await live()).toBe(true);
    await db.kysely
      .updateTable("app.computer_commands")
      .set({ run_deadline: new Date(now) })
      .where("id", "=", id)
      .execute();
    expect(await live()).toBe(false);

    await polled(0);
    await disconnect(target.id);
    expect(await live()).toBe(false);
  });
});
