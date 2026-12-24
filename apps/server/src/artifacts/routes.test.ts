import { accepts } from "@open-cowork/contract";
import { beforeAll, beforeEach, expect, test } from "vitest";
import {
  createDesktopSessionRow,
  PUBLIC,
  seedUser,
  U1,
  U2,
  U3,
} from "../testing/identity.js";
import { forEachServerEngine, request } from "../testing/kit.js";
import { publishArtifact } from "./service.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read any body shape.
const json = async (r: Response): Promise<any> => r.json();

const LIST = "/v1/apps";
const detail = (id: string) => `/v1/apps/${id}`;
const retire = (id: string) => `/v1/artifact-views/${id}/retire`;
const dashboard = (id: string) => `/v1/apps/${id}/dashboard`;
const NOT_FOUND = { error: "artifact_not_found" };

forEachServerEngine("artifact routes", ({ db, deps, app }) => {
  const bearers: Record<string, string> = {};

  beforeAll(async () => {
    await seedUser(db, U1);
    await seedUser(db, U2);
    await seedUser(db, U3, { groups: ["cowork_users", "cowork_admins"] });
    for (const u of [U1, U2, U3]) {
      bearers[u] = await createDesktopSessionRow(db, u);
    }
  });

  beforeEach(async () => {
    await db.kysely.deleteFrom("app.artifacts").execute();
  });

  const as = (user: string) => ({
    get: (path: string) =>
      request(app, "GET", path, { host: PUBLIC, bearer: bearers[user] }),
    post: (path: string, body?: unknown) =>
      request(app, "POST", path, { host: PUBLIC, bearer: bearers[user], body }),
  });
  const publish = (userId: string, title: string) =>
    publishArtifact(deps, {
      userId,
      title,
      html: "<p>hi</p>",
      data: { n: 1 },
      source: "manual",
      isAdmin: userId === U3,
    });
  const listed = async (user: string) => {
    const r = await as(user).get(LIST);
    expect(r.status).toBe(200);
    return (await json(r)).items as {
      view: { id: string };
      canManage: boolean;
      onDashboard: boolean;
    }[];
  };

  test("list_is_enabled_and_passes_the_client_check", async () => {
    const { id } = await publish(U1, "Sales");
    const gone = await publish(U1, "Old");
    expect((await as(U1).post(retire(gone.id))).status).toBe(204);
    const r = await as(U1).get(LIST);
    expect(r.status).toBe(200);
    const body = await json(r);
    expect(accepts.savedAppList(body)).toBe(true);
    expect(body.enabled).toBe(true);
    expect(body.sharingEnabled).toBe(false);
    expect(body.items.map((i: { view: { id: string } }) => i.view.id)).toEqual([
      id,
    ]);
  });

  test("detail_passes_the_client_schema_and_carries_the_shim", async () => {
    const { id } = await publish(U1, "Sales");
    const r = await as(U1).get(detail(id));
    expect(r.status).toBe(200);
    const body = await json(r);
    expect(accepts.savedAppDetail(body)).toBe(true);
    expect(body.html).toContain("ui/initialize");
    const q = await as(U1).get(
      `${detail(id)}?revisionId=other&receiptId=r&timeZone=UTC`,
    );
    expect(q.status).toBe(200);
    expect(await json(q)).toEqual(body);
  });

  test("another_members_artifact_is_not_found", async () => {
    const { id } = await publish(U1, "Sales");
    for (const user of [U2, U3]) {
      for (const r of [
        await as(user).get(detail(id)),
        await as(user).post(retire(id)),
      ]) {
        expect([user, r.status]).toEqual([user, 404]);
        expect(await json(r)).toMatchObject(NOT_FOUND);
      }
    }
    expect((await listed(U1)).map((i) => i.view.id)).toEqual([id]);
  });

  test("a_non_uuid_id_is_not_found", async () => {
    for (const user of [U1, U3]) {
      for (const r of [
        await as(user).get(detail("x")),
        await as(user).post(retire("x")),
        await as(user).post(dashboard("x"), { added: true }),
        await as(user).post(dashboard("x")),
      ]) {
        expect([user, r.status]).toEqual([user, 404]);
        expect(await json(r)).toMatchObject(NOT_FOUND);
      }
    }
  });

  test("owner_retires_and_the_list_drops_it", async () => {
    const { id } = await publish(U1, "Sales");
    // The desktop offers Delete only on an item that says so.
    expect(await listed(U1)).toMatchObject([{ view: { id }, canManage: true }]);
    const r = await as(U1).post(retire(id));
    expect(r.status).toBe(204);
    expect(await r.text()).toBe("");
    expect(await listed(U1)).toEqual([]);
    expect((await as(U1).get(detail(id))).status).toBe(404);
  });

  test("admin_pins_own_artifact_and_every_member_lists_it", async () => {
    const { id } = await publish(U3, "Team");
    const r = await as(U3).post(dashboard(id), { added: true });
    expect(r.status).toBe(204);
    expect(await r.text()).toBe("");
    for (const user of [U1, U2]) {
      const [item] = await listed(user);
      expect(item).toMatchObject({
        view: { id },
        onDashboard: true,
        canManage: false,
      });
    }
    expect((await as(U2).get(detail(id))).status).toBe(200);
    expect((await as(U3).post(dashboard(id), { added: false })).status).toBe(
      204,
    );
    expect(await listed(U2)).toEqual([]);
  });

  test("a_member_pin_is_forbidden", async () => {
    const { id } = await publish(U1, "Sales");
    const r = await as(U1).post(dashboard(id), { added: true });
    expect(r.status).toBe(403);
    expect(await json(r)).toEqual({
      error: "forbidden",
      message: "Only administrators can pin artifacts.",
    });
    expect(await listed(U2)).toEqual([]);
  });

  test("an_admin_retires_a_pinned_artifact", async () => {
    const { id } = await publish(U3, "Team");
    await as(U3).post(dashboard(id), { added: true });
    const own = await publish(U1, "Mine");
    // Pinning a member's row the admin cannot see is a 404.
    expect((await as(U3).post(dashboard(own.id), { added: true })).status).toBe(
      404,
    );
    expect((await as(U1).post(retire(id))).status).toBe(403);
    expect((await as(U3).post(retire(id))).status).toBe(204);
    expect((await listed(U1)).map((i) => i.view.id)).toEqual([own.id]);
  });

  test("save_and_share_answer_feature_disabled_with_a_message", async () => {
    const { id } = await publish(U1, "Sales");
    const cases = [
      [
        `/v1/apps/${id}/save`,
        "Artifacts are saved when your agent publishes them.",
      ],
      [
        `/v1/apps/${id}/share`,
        "Sharing artifacts isn't available on this server.",
      ],
    ] as const;
    for (const [path, message] of cases) {
      const r = await as(U1).post(path, {});
      expect([path, r.status]).toEqual([path, 404]);
      expect(await json(r)).toEqual({ error: "feature_disabled", message });
      const anon = await request(app, "POST", path, { host: PUBLIC, body: {} });
      expect([path, anon.status]).toEqual([path, 401]);
    }
  });

  test("dashboard_refuses_a_body_without_added", async () => {
    const { id } = await publish(U3, "Team");
    for (const body of [undefined, {}, { added: "yes" }, [true]]) {
      const r = await as(U3).post(dashboard(id), body);
      expect([body, r.status]).toEqual([body, 400]);
      expect((await json(r)).error).toBe("invalid_request");
    }
    expect((await listed(U1)).length).toBe(0);
  });

  test("dashboard_checks_404_and_403_before_the_body", async () => {
    const { id } = await publish(U3, "Team");
    await as(U3).post(dashboard(id), { added: true });
    const forbidden = await as(U1).post(dashboard(id), { added: "yes" });
    expect(forbidden.status).toBe(403);
    expect(await json(forbidden)).toEqual({
      error: "forbidden",
      message: "Only administrators can pin artifacts.",
    });
    const missing = await as(U3).post(
      dashboard("00000000-0000-4000-8000-000000000000"),
      {},
    );
    expect(missing.status).toBe(404);
    expect(await json(missing)).toMatchObject(NOT_FOUND);
  });
});
