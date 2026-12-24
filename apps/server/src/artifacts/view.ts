import { createHash } from "node:crypto";
import type { ArtifactViewer } from "./service.js";
import { servedHtml } from "./shim.js";

/** `app.artifacts` without `html` and `data`, which the list never selects. */
export type ArtifactRow = {
  id: string;
  owner_id: string;
  title: string;
  description: string | null;
  revision_id: string;
  source: "manual" | "scheduled";
  on_dashboard: boolean;
  retired_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

export type ArtifactRecord = ArtifactRow & {
  html: string;
  data: string | null;
};

type Viewer = Pick<ArtifactViewer, "userId" | "isAdmin" | "readOnly">;

const iso = (d: Date) => new Date(d).toISOString();

/** The desktop reads no digest of a saved app; this only meets the format. */
const digestOf = (revisionId: string) =>
  `sha256:${createHash("sha256").update(revisionId).digest("hex")}`;

function revisionOf(row: ArtifactRow) {
  const digest = digestOf(row.revision_id);
  return {
    id: row.revision_id,
    artifactViewId: row.id,
    resourceUri: `ui://openwork/artifacts/${row.id}/views/${row.revision_id}/index.html`,
    buildStatus: "ready" as const,
    sourceDigest: digest,
    resourceDigest: digest,
    outputSchemaDigest: digest,
    csp: {
      connectDomains: [],
      resourceDomains: [],
      frameDomains: [],
      baseUriDomains: [],
    },
    diagnostics: [],
    compilerName: "open-cowork",
    compilerVersion: "1",
    reactVersion: "none",
    compiledHtmlBytes: null,
    retiredAt: null,
    createdAt: iso(row.updated_at),
  };
}

export function summaryOf(row: ArtifactRow, viewer: Viewer) {
  return {
    view: {
      dataMode: "snapshot" as const,
      id: row.id,
      configObjectId: row.id,
      title: row.title,
      description: row.description,
      status: "active" as const,
      activeRevisionId: row.revision_id,
      revisions: [revisionOf(row)],
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    },
    workflowTitle: row.title,
    canManage:
      !viewer.readOnly && (row.owner_id === viewer.userId || viewer.isAdmin),
    onDashboard: row.on_dashboard,
  };
}

export function detailOf(row: ArtifactRecord, viewer: Viewer, now: number) {
  const revision = revisionOf(row);
  return {
    ...summaryOf(row, viewer),
    revision,
    html: servedHtml(row.html, row.data),
    payload: {
      schemaVersion: "1" as const,
      artifact: {
        title: row.title,
        description: row.description,
        pluginId: "open-cowork",
        configObjectId: row.id,
        configObjectVersionId: row.revision_id,
        receiptId: row.revision_id,
        automationRunId: null,
        source: row.source,
        generatedAt: iso(row.updated_at),
        resultDigest: revision.sourceDigest,
        rendererVersion: "codemode-markdown-v1" as const,
        freshness: {
          state: "fresh" as const,
          ageMs: Math.max(0, now - row.updated_at.getTime()),
        },
      },
      // The page reads its data inline, from the shim.
      data: null,
    },
    previewNotice: null,
  };
}
