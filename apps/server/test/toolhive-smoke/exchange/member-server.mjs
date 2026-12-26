// The real built server behind vMCP's helper entry: its internal app, skill service and database.
// run.ts adds members, their tokens and private skills, and later organization skills, through /smoke/*.
import { serve } from "@hono/node-server";
import { hashToken, openDatabase } from "@open-cowork/core";
import { testConfig } from "@open-cowork/core/testing/config";
import { Hono } from "hono";
import { ensureOrg, recordLogin } from "../../../dist/identity/login.js";
import { internalApp } from "../../../dist/mcp/internal-app.js";
import { migrateAll } from "../../../dist/migrate-all.js";
import { parseSkillArchive } from "../../../dist/skills/catalog.js";
import { activeSkills } from "../../../dist/skills/private.js";
import { createSkill } from "../../../dist/skills/service.js";
import { makeTestDeps } from "../../../dist/testing/deps.js";
import { archiveCommit, tarGz } from "../../../dist/testing/skill-archive.js";
import { seedProviders } from "../../../dist/upstream/providers.js";

const config = {
  ...testConfig,
  mcp: {
    introspection: { clientId: "vmcp-tools", clientSecret: "smoke-secret" },
    namespace: "xchg",
    policyName: "mcp-policy",
    vmcpName: "tools",
    exchangeClientSecret: "xchg-secret",
    internalPort: 8081,
    memberSkills: true,
  },
};

const files = [
  {
    path: "agents/smoke-agent.md",
    data: "---\ndescription: The smoke test's agent.\nmode: all\n---\nSMOKE-AGENT-BODY\n",
  },
];
let catalog;
const publishOrg = (name) => {
  files.push({
    path: `skills/${name}/SKILL.md`,
    data: `---\nname: ${name}\ndescription: The organization's.\n---\nORG-BODY-${name}\n`,
  });
  catalog = parseSkillArchive(tarGz(files), {
    commit: archiveCommit,
    path: "skills",
  });
};
publishOrg("smoke-org");

const db = await openDatabase({ pglite: "memory://smoke" });
await migrateAll(db, config);
await ensureOrg(db, config.org);
// One service every member may use and nobody has connected, for the connect card.
await seedProviders(db, config);
await db.kysely
  .updateTable("app.upstream_providers")
  .set({ enabled: true })
  .where("id", "=", "github")
  .execute();
await db.kysely
  .insertInto("app.mcp_grants")
  .values({
    subject_type: "group",
    subject: config.pocketId.usersGroup,
    backend: "github",
    effect: "permit",
    actions: ["call"],
    created_by: "smoke",
  })
  .execute();
const deps = makeTestDeps(
  { db, config },
  { log: console.log, skills: { current: () => catalog } },
);

const app = new Hono();
app.post("/smoke/member", async (c) => {
  const { sub, tokens } = await c.req.json();
  await recordLogin(deps, {
    sub,
    email: `${sub}@example.com`,
    name: sub,
    groups: [config.pocketId.usersGroup],
  });
  await db.kysely
    .insertInto("app.mcp_tokens")
    .values(
      Object.entries(tokens).map(([kind, token]) => ({
        sha256: hashToken(token),
        user_id: sub,
        client_kind: kind,
        client_id: kind,
        subject_ref: kind === "desktop" ? null : "smoke",
        scopes: ["mcp:read", "mcp:write"],
        created_at: new Date(),
        expires_at: new Date(Date.now() + 3_600_000),
      })),
    )
    .execute();
  return c.json({});
});
app.post("/smoke/skill", async (c) => {
  const { sub, name, markdown } = await c.req.json();
  const by = { userId: sub, ip: null };
  const id = await createSkill(deps, by, { title: name, name, markdown });
  const saved = (await activeSkills(db, sub)).find((s) => s.id === id);
  return c.json({ id, capability: `plugin:${id}:${saved.object_id}` });
});
app.post("/smoke/org", async (c) => {
  publishOrg((await c.req.json()).name);
  return c.json({});
});
app.get("/smoke/catalog", (c) => c.json(catalog));
app.route("/", internalApp(deps));
serve({ fetch: app.fetch, port: 8081 });
