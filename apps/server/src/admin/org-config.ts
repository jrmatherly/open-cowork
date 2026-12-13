import { createHash } from "node:crypto";
import {
  getVersion,
  listVersions,
  type OrgConfigError,
  publish,
  saveDraft,
  sql,
  validateOrgConfig,
} from "@open-cowork/core";
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { AppEnv, ServerDeps } from "../deps.js";
import { HttpError, readBody } from "../http/errors.js";
import { type Principal, requireAdmin } from "../http/principal.js";
import { versionParam } from "../http/version-param.js";
import { listOfferedModels, OCW_PROVIDER_ID } from "../models/offered.js";
import { adminWrite } from "./audit-write.js";
import { emailsOf } from "./emails.js";

/** A draft org config offering every model on offer. Each surface sets the provider's URL, npm and key itself. */
export async function seedFromProviders(deps: ServerDeps): Promise<object> {
  const models = await listOfferedModels(deps);
  return {
    provider: {
      [OCW_PROVIDER_ID]: {
        name: "Open CoWork",
        models: Object.fromEntries(models.map((id) => [id, {}])),
      },
    },
  };
}

const versionOf = (c: Context<AppEnv>) => versionParam(c.req.param("v"));

const invalid = (c: Context<AppEnv>, details: OrgConfigError[]) =>
  c.json({ error: "invalid_config", details }, 422);

/** Hex SHA-256 of the config as the stored row returns it (jsonb sorts keys), for the audit row. */
const sha256Of = (config: unknown) =>
  createHash("sha256").update(JSON.stringify(config)).digest("hex");

/** The versioned org config: drafts, publish (and rollback by re-publishing) and a seed from the offered models. */
export function orgConfigRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const admin = requireAdmin(deps);
  const orgId = deps.config.org.id;
  const origin = deps.config.publicUrl;
  const actor = (c: Context<AppEnv>) => (c.var.principal as Principal).userId;

  app.get("/api/admin/org-config/versions", admin, async (c) => {
    const versions = await listVersions(deps.db, orgId);
    const email = await emailsOf(
      deps.db,
      versions.map((v) => v.createdBy),
    );
    return c.json({
      versions: versions.map((v) => ({
        ...v,
        createdByEmail: email(v.createdBy),
      })),
    });
  });

  app.get("/api/admin/org-config/versions/:v", admin, async (c) => {
    const row = await getVersion(deps.db, orgId, versionOf(c));
    if (row === null) throw new HttpError(404, "not_found");
    return c.json(row);
  });

  const BODY = z.object({ config: z.unknown() });

  app.post("/api/admin/org-config/validate", admin, async (c) => {
    const check = validateOrgConfig((await readBody(c, BODY)).config, {
      origin,
    });
    return check.ok ? c.body(null, 204) : invalid(c, check.errors);
  });

  app.post("/api/admin/org-config/versions", admin, async (c) => {
    const { config } = await readBody(c, BODY);
    const check = validateOrgConfig(config, { origin });
    if (!check.ok) return invalid(c, check.errors);
    // The config as jsonb will return it (keys reordered), so this hash matches publish's.
    const stored = await sql<{ config: object }>`
      select cast(${JSON.stringify(config)} as jsonb) as config`.execute(
      deps.db.kysely,
    );
    const { version } = await adminWrite(
      deps,
      c,
      {
        action: "org_config.saved",
        targetType: "org_config",
        after: { sha256: sha256Of(stored.rows[0]?.config) },
      },
      (trx) => saveDraft(trx, orgId, config as object, actor(c)),
    );
    return c.json({ version }, 201);
  });

  app.post("/api/admin/org-config/versions/:v/publish", admin, async (c) => {
    const v = versionOf(c);
    const row = await getVersion(deps.db, orgId, v);
    if (row === null) throw new HttpError(404, "not_found");
    // A row saved before a rule changed must not reach every CLI user.
    const check = validateOrgConfig(row.config, { origin });
    if (!check.ok) return invalid(c, check.errors);
    await adminWrite(
      deps,
      c,
      {
        action: "org_config.published",
        targetType: "org_config",
        targetId: String(v),
        after: { version: v, sha256: sha256Of(row.config) },
      },
      (trx) => publish(trx, orgId, v, actor(c)),
    );
    return c.body(null, 204);
  });

  app.post("/api/admin/org-config/seed", admin, async (c) => {
    if (deps.models === undefined) {
      throw new HttpError(503, "models_not_configured");
    }
    return c.json({ config: await seedFromProviders(deps) });
  });

  return app;
}
