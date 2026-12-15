import { accepts } from "@open-cowork/contract";
import { beforeEach, expect, test } from "vitest";
import { createDesktopSession } from "../../desktop/sessions.js";
import { PUBLIC, seedUser, U1 } from "../../testing/identity.js";
import { forEachServerEngine, request } from "../../testing/kit.js";

forEachServerEngine("v1 org", ({ deps, db, app }) => {
  let token: string;
  beforeEach(async () => {
    await db.kysely.deleteFrom("app.sessions_desktop").execute();
    await db.kysely.deleteFrom("app.users").execute();
    await seedUser(db, U1);
    token = (
      await createDesktopSession(deps, {
        userId: U1,
        orgId: deps.config.org.id,
        via: "handoff",
      })
    ).token;
  });

  test("serves the audited client-only features", async () => {
    const r = await request(app, "GET", "/v1/org", {
      host: PUBLIC,
      bearer: token,
    });
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toEqual({
      features: {
        sideQuestions: true,
        parentSideChats: true,
        sideChatActions: true,
        singleSlotSidePane: true,
        dictationPushToTalk: true,
        composerPasteLinks: true,
        unifiedFileActions: true,
        assistantProseClipboard: true,
      },
    });
    expect(accepts.orgFeatures(body)).toBe(true);
  });

  test("401 without a session", async () => {
    const r = await request(app, "GET", "/v1/org", { host: PUBLIC });
    expect(r.status).toBe(401);
  });
});
