import { accepts } from "@open-cowork/contract";
import { expect, test } from "vitest";
import {
  type ArtifactRecord,
  type ArtifactRow,
  detailOf,
  summaryOf,
} from "./view.js";

const OWNER = "u-owner";
const owner = { userId: OWNER, isAdmin: false };
const NOW = Date.parse("2026-12-18T12:00:00.000Z");
const row: ArtifactRow = {
  id: "0b6c2f9e-4a1d-4c8e-9a52-6f0e1d2c3b4a",
  owner_id: OWNER,
  title: "Sales",
  description: "Weekly sales",
  revision_id: "7d1e5c3a-2b4f-4a6e-8c9d-0e1f2a3b4c5d",
  source: "scheduled",
  on_dashboard: true,
  retired_at: null,
  created_at: new Date(NOW - 7_200_000),
  updated_at: new Date(NOW - 60_000),
};
const record: ArtifactRecord = {
  ...row,
  html: "<p>hi</p>",
  data: JSON.stringify({ n: 1 }),
  query: null,
};

test("detail_passes_the_client_schema", () => {
  expect(accepts.savedAppDetail(detailOf(record, owner, NOW))).toBe(true);
  expect(
    accepts.savedAppDetail(
      detailOf({ ...record, data: null, description: null }, owner, NOW),
    ),
  ).toBe(true);
});

test("detail_is_renderable_and_saved", () => {
  const d = detailOf(record, owner, NOW);
  expect(d.html).toContain(
    `window.openworkData=JSON.parse(${JSON.stringify(record.data)})`,
  );
  expect(d.html).toContain("<p>hi</p>");
  expect(d.payload).not.toBeNull();
  expect(d.revision).not.toBeNull();
  expect(d.view.activeRevisionId).toBe(d.revision.id);
  expect(d.view.revisions).toEqual([d.revision]);
  expect(d.payload.artifact).toMatchObject({
    title: "Sales",
    source: "scheduled",
    receiptId: row.revision_id,
    configObjectVersionId: row.revision_id,
    generatedAt: row.updated_at.toISOString(),
    freshness: { state: "fresh", ageMs: 60_000 },
  });
  expect(d.previewNotice).toBeNull();
  expect(
    detailOf(record, owner, NOW - 120_000).payload.artifact.freshness,
  ).toEqual({ state: "fresh", ageMs: 0 });
});

test("summary_needs_no_html", () => {
  const s = summaryOf(row, owner);
  expect(accepts.savedAppList({ enabled: true, items: [s] })).toBe(true);
  expect(JSON.stringify(s)).not.toContain("<p>hi</p>");
  expect(s).toMatchObject({
    workflowTitle: "Sales",
    onDashboard: true,
    view: {
      dataMode: "snapshot",
      status: "active",
      id: row.id,
      configObjectId: row.id,
    },
  });
});

test("list_passes_the_client_check", () => {
  const items = [row, { ...row, on_dashboard: false, owner_id: "u-other" }].map(
    (r) => summaryOf(r, owner),
  );
  expect(
    accepts.savedAppList({ enabled: true, sharingEnabled: false, items }),
  ).toBe(true);
});

test("can_manage_is_owner_or_admin", () => {
  expect(summaryOf(row, owner).canManage).toBe(true);
  expect(summaryOf(row, { userId: "u-b", isAdmin: false }).canManage).toBe(
    false,
  );
  expect(summaryOf(row, { userId: "u-b", isAdmin: true }).canManage).toBe(true);
  for (const isAdmin of [true, false]) {
    const viewer = { userId: OWNER, isAdmin, readOnly: true };
    expect(summaryOf(row, viewer).canManage).toBe(false);
  }
});

test("the_resource_uri_names_the_view_and_revision", () => {
  const [revision] = summaryOf(row, owner).view.revisions;
  expect(revision?.resourceUri).toBe(
    `ui://openwork/artifacts/${row.id}/views/${row.revision_id}/index.html`,
  );
  expect(revision?.artifactViewId).toBe(row.id);
});
