import { accepts } from "@open-cowork/contract";
import { listAudit } from "@open-cowork/core";
import type { Hono } from "hono";
import { beforeEach, expect, test } from "vitest";
import type { AppEnv, ServerDeps } from "../deps.js";
import { createApp } from "../http/app.js";
import { compilePolicy, type Grant } from "../mcp/cedar/compile.js";
import { mintDesktopToken } from "../mcp/tokens.js";
import { type FakeDriveFile, fakeGoogle } from "../testing/fake-google.js";
import { seedUser, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps, request } from "../testing/kit.js";
import { seedProviders } from "../upstream/providers.js";
import { disconnect, saveConnection, storeDepsOf } from "../upstream/store.js";
import { COPY } from "./copy.js";

const MIB = 1024 * 1024;
const APPS = "application/vnd.google-apps.";
const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const PDF_BYTES = new Uint8Array(20 * MIB).map((_, i) => (i * 7) % 251);

forEachServerEngine("direct downloads", ({ db, config }) => {
  const logs: string[] = [];
  let google: ReturnType<typeof fakeGoogle>;
  let deps: ServerDeps;
  let app: Hono<AppEnv>;
  let bearer: string;
  // Audit rows can't be deleted, so every test reads its own file's.
  let pdf: string;
  let runs = 0;

  const add = (id: string, over: Partial<FakeDriveFile> = {}) =>
    google.files.set(id, {
      id,
      name: "Plan",
      mimeType: "application/pdf",
      version: "7",
      parents: ["folder1"],
      modifiedTime: "2026-12-17T00:00:00.000Z",
      ...over,
    });

  const get = (path: string, headers?: Record<string, string>) =>
    request(
      app,
      "GET",
      `/v1/direct-downloads/google-workspace/drive-files/${path}`,
      { bearer, headers },
    );
  const chunk = (id: string, range: string) =>
    get(`${id}/content`, { range: `bytes=${range}` });
  const refusal = async (r: Response) => ({
    status: r.status,
    ...((await r.json()) as { error: string; message?: string }),
  });
  const downloads = async (id: string) =>
    (await listAudit(db, { limit: 100, action: "direct.download" })).filter(
      (r) => r.targetId === id,
    );

  async function publish(...more: Partial<Grant>[]): Promise<void> {
    const grants = [{}, ...more].map(
      (g, i): Grant => ({
        id: `g${i}`,
        subjectType: "group",
        subject: "cowork_users",
        backend: "google-drive",
        tool: null,
        effect: "permit",
        actions: ["call", "read"],
        conditions: {},
        ...g,
      }),
    );
    const compiled = compilePolicy(grants, ["google-drive"]);
    await db.kysely
      .insertInto("app.mcp_policy_versions")
      .values({
        cedar_text: compiled.text,
        sha256: Buffer.from(compiled.sha256, "hex"),
        status: "applied",
        created_by: "admin",
        applied_at: new Date(),
      })
      .execute();
  }

  beforeEach(async () => {
    for (const t of [
      "app.upstream_connections",
      "app.mcp_tokens",
      "app.mcp_policy_versions",
      "app.users",
      "app.upstream_providers",
    ] as const)
      await db.kysely.deleteFrom(t).execute();
    await seedProviders(db, config);
    await db.kysely
      .updateTable("app.upstream_providers")
      .set({ enabled: true })
      .where("id", "=", "google")
      .execute();
    await seedUser(db, U1);
    logs.length = 0;
    google = fakeGoogle();
    deps = {
      ...makeTestDeps(
        {
          db,
          config: {
            ...config,
            mcp: {
              introspection: { clientId: "vmcp-tools", clientSecret: "intro" },
              namespace: "mcp",
              policyName: "mcp-policy",
              vmcpName: "tools",
              internalPort: 8081,
            },
          },
        },
        { log: (l) => logs.push(l) },
      ),
      fetch: google.fetch,
    };
    app = createApp(deps);
    await publish();
    await saveConnection(storeDepsOf(deps), U1, "google", {
      accessToken: "google-access",
      accessExpiresAt: new Date(Date.now() + 3_600_000),
      refreshToken: null,
      refreshExpiresAt: null,
      scopes: [],
      account: { id: null, label: null },
    });
    ({ token: bearer } = await mintDesktopToken(db, U1, "s1", ["mcp:read"]));
    runs += 1;
    pdf = `pdf-${runs}`;
    add(pdf, { bytes: PDF_BYTES, headRevisionId: "rev1" });
    add("sheet", { mimeType: `${APPS}spreadsheet` });
    add(`doc-${runs}`, { mimeType: `${APPS}document` });
  });

  test("describe_blob", async () => {
    const r = await get(`${pdf}?connectionId=google-workspace`);
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toEqual({
      file: {
        id: pdf,
        name: "Plan",
        mimeType: "application/pdf",
        native: false,
        revision: "rev1",
        md5Checksum: expect.stringMatching(/^[0-9a-f]{32}$/),
        size: 20 * MIB,
        webViewLink: `https://drive.example.test/${pdf}`,
        parents: ["folder1"],
      },
      download: {
        format: null,
        mimeType: "application/pdf",
        extension: null,
        size: 20 * MIB,
        exported: false,
        maxBytes: 250 * MIB,
      },
    });
    expect(accepts.driveDescribe(body)).toBe(true);
    const [call] = google.seen;
    expect(call?.url.origin).toBe("https://www.googleapis.com");
    expect(call?.url.searchParams.get("supportsAllDrives")).toBe("true");
    expect(call?.headers.get("authorization")).toBe("Bearer google-access");
  });

  test("describe_native_defaults_to_first_format", async () => {
    const body = await (await get("sheet")).json();
    expect(body).toMatchObject({
      file: { native: true, revision: "7", md5Checksum: null, size: null },
      download: {
        format: "xlsx",
        extension: ".xlsx",
        exported: true,
        size: null,
        maxBytes: 10485760,
      },
    });
    expect(accepts.driveDescribe(body)).toBe(true);
  });

  test("describe_refusals", async () => {
    add("folder", { mimeType: `${APPS}folder` });
    add("huge", { size: 251 * MIB });
    const formats = COPY.formats("xlsx, csv, pdf");
    const invalid = COPY.invalidPayload("fileId");
    for (const [path, status, error, message] of [
      ["sheet?format=docx", 400, "unsupported_format", formats],
      ["sheet?format=constructor", 400, "unsupported_format", formats],
      ["sheet?format=%00", 400, "unsupported_format", formats],
      [`${pdf}?format=pdf`, 400, "format_not_applicable", COPY.noConversion],
      ["folder", 400, "not_downloadable", COPY.notDownloadable],
      ["huge", 413, "file_too_large", COPY.tooLargePull],
      ["a.b", 400, "invalid_payload", invalid],
      ["%00", 400, "invalid_payload", invalid],
      ["a%2Fb/content", 400, "invalid_payload", invalid],
      [
        `${pdf}?connectionId=other`,
        409,
        "connection_unavailable",
        COPY.connection,
      ],
    ] as const)
      expect({ path, ...(await refusal(await get(path))) }).toEqual({
        path,
        status,
        error,
        message,
      });
  });

  test("trashed_file_is_409", async () => {
    add("binned", { bytes: new Uint8Array(3), trashed: true });
    expect(await refusal(await get("binned"))).toEqual({
      status: 409,
      error: "drive_file_trashed",
      message: COPY.trashed,
    });
  });

  test("content_chunk_is_exact_206_no_transform", async () => {
    const r = await chunk(pdf, "0-8388607");
    expect(r.status).toBe(206);
    expect(Object.fromEntries(r.headers)).toMatchObject({
      "content-type": "application/octet-stream",
      "content-length": "8388608",
      "content-range": "bytes 0-8388607/20971520",
      "cache-control": "no-store, no-transform",
    });
    const got = Buffer.from(await r.arrayBuffer());
    expect(got.equals(PDF_BYTES.subarray(0, 8 * MIB))).toBe(true);
    const [call] = google.seen;
    expect(call?.url.searchParams.get("supportsAllDrives")).toBe("true");
  });

  test("content_streams_and_a_hang_up_stops_google", async () => {
    let stopped = false;
    deps.fetch = (async () =>
      new Response(
        new ReadableStream({
          start: (s) => s.enqueue(new Uint8Array([1])),
          cancel: () => {
            stopped = true;
          },
        }),
        { status: 206 },
      )) as typeof fetch;
    const reader = (await chunk(pdf, "0-9")).body?.getReader();
    expect((await reader?.read())?.value).toEqual(new Uint8Array([1]));
    await reader?.cancel();
    expect(stopped).toBe(true);
  });

  test("content_needs_a_bounded_range", async () => {
    const none = await get(`${pdf}/content`);
    const invalid = {
      status: 416,
      error: "invalid_range",
      message: COPY.invalidPayload("range"),
    };
    expect(await refusal(none)).toEqual(invalid);
    expect(none.headers.get("cache-control")).toBe("no-store");
    for (const range of [
      "0-8388608",
      "5-4",
      "0-",
      "-5",
      "0-1,4-5",
      `${250 * MIB}-${250 * MIB}`,
    ])
      expect(await refusal(await chunk(pdf, range))).toEqual(invalid);
    expect(google.seen).toEqual([]);
    // Past the end of this file, which only Google knows.
    expect(
      await refusal(await chunk(pdf, `${20 * MIB}-${20 * MIB + 1}`)),
    ).toEqual(invalid);
  });

  test("export_streams_without_range", async () => {
    const doc = `doc-${runs}`;
    const r = await get(`${doc}/content?format=docx`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe(DOCX);
    expect(r.headers.get("cache-control")).toBe("no-store, no-transform");
    expect(await r.text()).toBe(`${doc} as ${DOCX}`);
    // files.export takes no other parameter.
    expect(
      Object.fromEntries(google.seen.at(-1)?.url.searchParams ?? []),
    ).toEqual({ mimeType: DOCX });
    expect(await downloads(doc)).toMatchObject([
      { after: { exported: true, format: "docx" } },
    ]);
  });

  test("disconnect_between_chunks_refuses_next_chunk", async () => {
    expect((await chunk(pdf, "0-1023")).status).toBe(206);
    await disconnect(storeDepsOf(deps), U1, "google", {
      sub: U2,
      kind: "user",
      via: "admin",
    });
    expect(await refusal(await chunk(pdf, "1024-2047"))).toMatchObject({
      status: 409,
      error: "google_reconnect_required",
    });
  });

  test("no_google_route_answers_404", async () => {
    const missing = {
      status: 409,
      error: "drive_file_not_found",
      message: COPY.notFound,
    };
    expect(await refusal(await get("gone"))).toEqual(missing);
    expect(await refusal(await chunk("gone", "0-9"))).toEqual(missing);
    expect(await refusal(await get("gone/content?format=pdf"))).toEqual(
      missing,
    );
  });

  test("download_is_audited_once_per_pull", async () => {
    for (const range of ["0-1023", "1024-2047", "2048-3071"])
      expect((await chunk(pdf, range)).status).toBe(206);
    const rows = await downloads(pdf);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorSub: U1,
      targetType: "drive_file",
      after: { exported: false, format: null },
      result: "ok",
    });
  });

  test("download_from_byte_one_is_audited", async () => {
    expect((await chunk(pdf, "1-1024")).status).toBe(206);
    expect(await downloads(pdf)).toHaveLength(1);
  });

  test("google_403_by_reason", async () => {
    const { origin } = new URL(config.publicUrl);
    for (const [reason, status, error, message] of [
      ["rateLimitExceeded", 503, "temporarily_unavailable", COPY.unavailable],
      ["storageQuotaExceeded", 409, "drive_storage_full", COPY.storageFull],
      [
        "insufficientPermissions",
        409,
        "google_reconnect_required",
        COPY.reconnect(`${origin}/connections`),
      ],
      ["accessNotConfigured", 502, "google_api_error", COPY.googleUnavailable],
      ["exportSizeLimitExceeded", 413, "export_too_large", COPY.exportTooLarge],
      ["appNotAuthorizedToFile", 403, "drive_access_denied", COPY.driveRefused],
    ] as const) {
      google = fakeGoogle();
      google.fail(/./, 403, reason);
      deps.fetch = google.fetch;
      logs.length = 0;
      expect({ reason, ...(await refusal(await get(pdf))) }).toEqual({
        reason,
        status,
        error,
        message,
      });
      expect(logs.includes("direct: google api not enabled")).toBe(
        reason === "accessNotConfigured",
      );
    }
    expect(await downloads(pdf)).toEqual([]);
  });

  test("other_google_failures", async () => {
    const answers = (r: () => Promise<Response>) => {
      deps.fetch = r as typeof fetch;
      return get(pdf).then(refusal);
    };
    const at = (status: number, body = "google text") =>
      answers(async () => new Response(body, { status }));
    const down = {
      status: 503,
      error: "temporarily_unavailable",
      message: COPY.unavailable,
    };
    const odd = {
      status: 502,
      error: "google_api_error",
      message: COPY.unavailable,
    };
    expect(await at(401)).toMatchObject({
      status: 409,
      error: "google_reconnect_required",
    });
    expect(await at(429)).toEqual(down);
    expect(await at(500)).toEqual(down);
    expect(await answers(() => Promise.reject(new Error("reset")))).toEqual(
      down,
    );
    expect(await at(400)).toEqual(odd);
    expect(await at(200)).toEqual(odd);
    // The newer error body names the reason only in `details`.
    expect(
      await at(
        403,
        JSON.stringify({
          error: { details: [{ reason: "SERVICE_DISABLED" }] },
        }),
      ),
    ).toMatchObject({ status: 502, error: "google_api_error" });
  });

  test("policy_deny_reads_no_drive_data", async () => {
    await publish({ tool: "download_file_content", effect: "forbid" });
    for (const r of [await get(pdf), await chunk(pdf, "0-9")])
      expect(await refusal(r)).toMatchObject({
        status: 403,
        error: "tool_not_permitted",
      });
    expect(google.seen).toEqual([]);
  });
});
