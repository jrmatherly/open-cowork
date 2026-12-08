import { appendAudit, withTx } from "@open-cowork/core";
import { type Context, Hono } from "hono";
import type { AppEnv, ServerDeps } from "../../deps.js";
import { clientIp } from "../../http/client-ip.js";
import { HttpError } from "../../http/errors.js";
import { type Principal, requireAdmin } from "../../http/principal.js";
import type { PolicyCluster } from "./k8s.js";
import {
  getPolicyVersion,
  listPolicyVersions,
  type PolicyVersionRow,
  type StartResult,
  startPolicyApply,
  syncMcpBackends,
  trackApply,
} from "./versions.js";

/** `PolicyVersionRow` for the portal: no Cedar text, dates as ISO strings. */
const view = ({ cedarText: _, ...r }: PolicyVersionRow) => ({
  ...r,
  createdAt: r.createdAt.toISOString(),
  appliedAt: r.appliedAt?.toISOString() ?? null,
});

const versionParam = (raw: string): number => {
  if (!/^[1-9][0-9]{0,9}$/.test(raw)) throw new HttpError(404, "not_found");
  return Number(raw);
};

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

  const answer = (c: Context<AppEnv>, r: StartResult) => {
    if (!r.started) {
      return r.reason === "publish_in_progress"
        ? c.json({ error: "publish_in_progress" }, 409)
        : c.json({ versionId: r.versionId, status: "applied", changed: false });
    }
    trackApply(r.done);
    return c.json({ versionId: r.versionId, status: "pending" }, 202);
  };

  app.get("/api/admin/mcp/policy/versions", admin, async (c) => {
    cluster();
    return c.json({ versions: (await listPolicyVersions(deps.db)).map(view) });
  });

  app.get("/api/admin/mcp/policy/versions/:version", admin, async (c) => {
    cluster();
    const version = versionParam(c.req.param("version"));
    const row = await getPolicyVersion(deps.db, version);
    if (row === null) throw new HttpError(404, "not_found");
    return c.json(view(row));
  });

  app.post("/api/admin/mcp/policy/publish", admin, async (c) => {
    const p = c.var.principal as Principal;
    return answer(
      c,
      await startPolicyApply(deps.db, cluster(), {
        kind: "publish",
        actorSub: p.userId,
      }),
    );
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
      })),
    });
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
