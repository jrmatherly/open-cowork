import { appendAudit, withTx } from "@open-cowork/core";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { emailsOf } from "../../admin/emails.js";
import type { AppEnv, ServerDeps } from "../../deps.js";
import { clientIp } from "../../http/client-ip.js";
import { HttpError, readBody } from "../../http/errors.js";
import { type Principal, requireAdmin } from "../../http/principal.js";
import { versionParam } from "../../http/version-param.js";
import { HELPER_BACKEND_ID } from "../cedar/compile.js";
import { dryRunAsUser } from "./dry-run.js";
import type { PolicyCluster } from "./k8s.js";
import {
  getPolicyVersion,
  listPolicyVersions,
  type PolicyVersionRow,
  type StartResult,
  sortsBeforeHelper,
  startPolicyApply,
  syncMcpBackends,
  trackApply,
} from "./versions.js";

/** `PolicyVersionRow` for the portal: no Cedar text, dates as ISO strings, and the creator's email. */
const view =
  (email: (id: string | null) => string | null) =>
  ({ cedarText: _, ...r }: PolicyVersionRow) => ({
    ...r,
    createdByEmail: email(r.createdBy),
    createdAt: r.createdAt.toISOString(),
    appliedAt: r.appliedAt?.toISOString() ?? null,
  });

const hint = z.boolean().optional();
const DRY_RUN = z.object({
  userId: z.string().min(1),
  clientKind: z.enum(["desktop", "cli", "workspace", "automation"]),
  automationId: z.string().min(1).optional(),
  backend: z.string().min(1).nullable(),
  tool: z.string().min(1),
  annotations: z
    .object({
      readOnlyHint: hint,
      destructiveHint: hint,
      idempotentHint: hint,
      openWorldHint: hint,
    })
    .optional(),
  action: z.enum(["call", "read"]),
  version: z
    .union([z.number().int().positive(), z.literal("draft")])
    .optional(),
});

/** The MCP policy routes the portal builds on. Publish and rollback answer 202 and apply in the background. */
export function policyAdminRoutes(deps: ServerDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const admin = requireAdmin(deps);
  const cluster = (): PolicyCluster => {
    if (deps.policyCluster === undefined) {
      throw new HttpError(503, "cluster_unavailable");
    }
    return deps.policyCluster;
  };

  const answer = (c: Context<AppEnv>, r: StartResult, extra = {}) => {
    if (!r.started && r.reason === "publish_in_progress") {
      return c.json({ error: "publish_in_progress" }, 409);
    }
    const backends = r.sortsBeforeHelper;
    let warnings = {};
    if (backends === null) {
      deps.log(
        "warn: backend_sorts_before_helper not checked, backend list unreadable",
      );
    } else if (backends.length > 0) {
      deps.log(`warn: backend_sorts_before_helper ${backends.join(",")}`);
      const message = `These backends sort before ${HELPER_BACKEND_ID} and could replace the org skills catalog; rename them: ${backends.join(", ")}`;
      warnings = {
        warnings: [{ code: "backend_sorts_before_helper", message, backends }],
      };
    }
    if (!r.started) {
      return c.json({
        versionId: r.versionId,
        status: "applied",
        changed: false,
        ...extra,
        ...warnings,
      });
    }
    trackApply(r.done);
    return c.json(
      { versionId: r.versionId, status: "pending", ...extra, ...warnings },
      202,
    );
  };

  app.get("/api/admin/mcp/policy/versions", admin, async (c) => {
    cluster();
    const rows = await listPolicyVersions(deps.db);
    const email = await emailsOf(
      deps.db,
      rows.map((r) => r.createdBy),
    );
    return c.json({ versions: rows.map(view(email)) });
  });

  app.get("/api/admin/mcp/policy/versions/:version", admin, async (c) => {
    cluster();
    const version = versionParam(c.req.param("version"));
    const row = await getPolicyVersion(deps.db, version);
    if (row === null) throw new HttpError(404, "not_found");
    return c.json(view(await emailsOf(deps.db, [row.createdBy]))(row));
  });

  app.post("/api/admin/mcp/policy/publish", admin, async (c) => {
    const p = c.var.principal as Principal;
    const r = await startPolicyApply(deps.db, cluster(), {
      kind: "publish",
      actorSub: p.userId,
      appResources: deps.config.mcp?.appResources,
    });
    return answer(c, r, { sortsBeforeAppBackend: r.sortsBeforeAppBackend });
  });

  app.post(
    "/api/admin/mcp/policy/versions/:version/apply",
    admin,
    async (c) => {
      const p = c.var.principal as Principal;
      const live = cluster();
      return answer(
        c,
        await startPolicyApply(deps.db, live, {
          kind: "rollback",
          version: versionParam(c.req.param("version")),
          actorSub: p.userId,
        }),
      );
    },
  );

  app.post("/api/admin/mcp/policy/dry-run", admin, async (c) => {
    cluster();
    const input = await readBody(c, DRY_RUN);
    return c.json(await dryRunAsUser(deps.db, input));
  });

  app.get("/api/admin/mcp/backends", admin, async (c) => {
    cluster();
    const rows = await deps.db.kysely
      .selectFrom("app.mcp_backends")
      .selectAll()
      .orderBy("id")
      .execute();
    return c.json({
      backends: rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        crName: r.cr_name,
        title: r.title,
        description: r.description,
        syncedAt: r.synced_at.toISOString(),
        sortsBeforeHelper: sortsBeforeHelper(r.id),
      })),
    });
  });

  app.get("/api/admin/mcp/skills/canary", admin, (c) => {
    cluster();
    if (deps.skillCanary === undefined) {
      throw new HttpError(503, "canary_unavailable");
    }
    return c.json({ canary: deps.skillCanary.state() });
  });

  app.post("/api/admin/mcp/backends/sync", admin, async (c) => {
    const p = c.var.principal as Principal;
    const synced = await syncMcpBackends(deps.db, cluster());
    deps.log(
      await withTx(deps.db, (t) =>
        appendAudit(t, {
          actorSub: p.userId,
          actorKind: "user",
          action: "mcp.backends.synced",
          targetType: "mcp_backends",
          after: { synced },
          ip: clientIp(c, deps.config),
          result: "ok",
        }),
      ),
    );
    return c.json({ synced });
  });

  return app;
}
