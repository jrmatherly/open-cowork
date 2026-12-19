import { expect, test } from "vitest";
import { forEachServerEngine, request } from "../../testing/kit.js";
import { QUIET_POSTS } from "./quiet.js";

forEachServerEngine("quiet routes", (ctx) => {
  test("quiet_posts_answer_204_with_no_session", async () => {
    expect(QUIET_POSTS).toHaveLength(3);
    for (const path of QUIET_POSTS) {
      const r = await request(ctx.app, "POST", path, {
        body: { events: [{ type: "task.started" }] },
      });
      expect({
        path,
        status: r.status,
        text: await r.text(),
        type: r.headers.get("content-type"),
      }).toEqual({ path, status: 204, text: "", type: null });
    }
  });

  // The desktop always sends its bearer, stale after expiry; a 401 would make startup diagnostics resend every launch.
  test("quiet_routes_ignore_a_stale_bearer", async () => {
    const bearer = `ocw_s_${"A".repeat(43)}`;
    for (const path of QUIET_POSTS) {
      const r = await request(ctx.app, "POST", path, { bearer, body: {} });
      expect({ path, status: r.status }).toEqual({ path, status: 204 });
    }
    const r = await request(
      ctx.app,
      "GET",
      "/v1/inference/analytics/settings",
      {
        bearer,
      },
    );
    expect(r.status).toBe(200);
  });

  test("analytics_settings_says_off", async () => {
    const r = await request(ctx.app, "GET", "/v1/inference/analytics/settings");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ enabled: false });
  });

  test("other_analytics_paths_stay_unrouted", async () => {
    for (const [method, path] of [
      ["GET", "/v1/inference/analytics/x"],
      ["POST", "/v1/inference/analytics/events"],
    ] as const) {
      const r = await request(ctx.app, method, path);
      expect({ path, status: r.status, body: await r.json() }).toEqual({
        path,
        status: 404,
        body: { error: "not_found" },
      });
    }
  });

  // Any other error code here makes the client plugin revoke the member's org access.
  test("inventory_events_404_body_is_unchanged", async () => {
    const r = await request(
      ctx.app,
      "GET",
      "/v1/inference-providers/inventory/events",
    );
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: "not_found" });
  });

  test("oversized_quiet_post_is_413", async () => {
    const r = await request(ctx.app, "POST", "/v1/telemetry/ingest", {
      body: "x".repeat(9 * 1024 * 1024),
    });
    expect(r.status).toBe(413);
    expect(await r.json()).toMatchObject({ error: "payload_too_large" });
  });
});
