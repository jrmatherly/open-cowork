import { accepts } from "@open-cowork/contract";
import { listAudit } from "@open-cowork/core";
import type { Hono } from "hono";
import { beforeEach, expect, test } from "vitest";
import type { AppEnv, ServerDeps } from "../deps.js";
import { createApp } from "../http/app.js";
import { compilePolicy, type Grant } from "../mcp/cedar/compile.js";
import { mintDesktopToken } from "../mcp/tokens.js";
import {
  FAKE_UPLOAD_ID,
  type FakeDriveFile,
  fakeGoogle,
} from "../testing/fake-google.js";
import { seedDesktopSession, seedUser, U1, U2 } from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps, request } from "../testing/kit.js";
import { seedProviders } from "../upstream/providers.js";
import { disconnect, saveConnection, storeDepsOf } from "../upstream/store.js";
import { COPY } from "./copy.js";
import { DRIVE_FULL_SCOPE } from "./policy.js";

const MIB = 1024 * 1024;
const APPS = "application/vnd.google-apps.";
const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const SHEET = `${APPS}spreadsheet`;
const XLSX =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const RECEIPT =
  "id,name,mimeType,modifiedTime,webViewLink,size,md5Checksum,headRevisionId,version";
const SIZE = 12 * MIB;
const PDF_BYTES = new Uint8Array(20 * MIB).map((_, i) => (i * 7) % 251);

forEachServerEngine("direct Google transfers", ({ db, config }) => {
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

  const open = (body: unknown) =>
    request(
      app,
      "POST",
      "/v1/direct-uploads/google-workspace/drive-upload-sessions",
      { bearer, body },
    );
  const file = { name: "Plan.pdf", size: SIZE, mimeType: "application/pdf" };
  const replace = (fileId: string, baseRevision = "rev1") =>
    open({ ...file, fileId, baseRevision });
  const sessions = () =>
    listAudit(db, { limit: 100, action: "direct.upload_session" });

  const connect = (scopes: string[] = []) =>
    saveConnection(storeDepsOf(deps), U1, "google", {
      accessToken: "google-access",
      accessExpiresAt: new Date(Date.now() + 3_600_000),
      refreshToken: null,
      refreshExpiresAt: null,
      scopes,
      account: { id: null, label: null },
    });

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
    await connect();
    ({ token: bearer } = await mintDesktopToken(
      db,
      U1,
      await seedDesktopSession(db, U1),
      ["mcp:read"],
    ));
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
    add("binned-doc", { mimeType: `${APPS}document`, trashed: true });
    expect(
      await refusal(await get("binned-doc/content?format=docx")),
    ).toMatchObject({ error: "drive_file_trashed" });
  });

  // The client describes the file again and restarts only for this code (drive-files.ts:606).
  test("file_that_shrank_between_chunks_is_retried", async () => {
    add("shrunk", { bytes: new Uint8Array(3) });
    expect(await refusal(await chunk("shrunk", "8-10"))).toMatchObject({
      status: 502,
      error: "google_api_error",
    });
  });

  test("every_google_call_has_a_time_limit", async () => {
    const signals: unknown[] = [];
    deps.fetch = ((url: string, init: RequestInit) => {
      signals.push(init.signal);
      return google.fetch(url, init);
    }) as typeof fetch;
    await get(pdf);
    await chunk(pdf, "0-9");
    await open(file);
    expect(signals).toHaveLength(3);
    for (const s of signals) expect(s).toBeInstanceOf(AbortSignal);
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
    expect(await at(400)).toMatchObject({
      status: 502,
      error: "google_api_error",
      message: COPY.googleRefused,
    });
    expect(await at(429)).toEqual(down);
    expect(await at(500)).toEqual(down);
    expect(await answers(() => Promise.reject(new Error("reset")))).toEqual(
      down,
    );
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

  test("session_for_new_file", async () => {
    const r = await open({
      ...file,
      folderId: "folder1",
      connectionId: "google-workspace",
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const body = await r.json();
    expect(accepts.driveUploadSession(body, SIZE)).toBe(true);
    expect(body).not.toHaveProperty("replaces");
    expect(google.seen).toHaveLength(1);
    const [call] = google.seen;
    expect(call?.method).toBe("POST");
    expect(call?.url.origin).toBe("https://www.googleapis.com");
    expect(call?.url.pathname).toBe("/upload/drive/v3/files");
    expect(Object.fromEntries(call?.url.searchParams ?? [])).toEqual({
      uploadType: "resumable",
      supportsAllDrives: "true",
      fields: RECEIPT,
    });
    expect(Object.fromEntries(call?.headers ?? [])).toMatchObject({
      authorization: "Bearer google-access",
      "content-type": "application/json; charset=UTF-8",
      "x-upload-content-type": "application/pdf",
      "x-upload-content-length": String(SIZE),
    });
    expect(call?.json).toEqual({ name: "Plan.pdf", parents: ["folder1"] });
    const [row] = await sessions();
    expect(row).toMatchObject({
      actorSub: U1,
      targetType: "drive_file",
      targetId: null,
      after: { mode: "create", size: SIZE },
      result: "ok",
    });
  });

  test("session_without_folder_names_no_parent", async () => {
    expect((await open(file)).status).toBe(200);
    expect(google.seen[0]?.json).toEqual({ name: "Plan.pdf" });
  });

  test("session_keeps_a_type_with_parameters", async () => {
    const mimeType = "text/html; charset=utf-8";
    expect((await open({ ...file, mimeType })).status).toBe(200);
    expect(google.seen[0]?.headers.get("x-upload-content-type")).toBe(mimeType);
  });

  test("session_copy_converts", async () => {
    const r = await open({
      name: "Plan (edited)",
      size: SIZE,
      mimeType: XLSX,
      convertTo: SHEET,
    });
    expect(r.status).toBe(200);
    const [call] = google.seen;
    expect(call?.json).toEqual({ name: "Plan (edited)", mimeType: SHEET });
    expect(call?.headers.get("x-upload-content-type")).toBe(XLSX);
    expect(call?.url.searchParams.get("fields")).toBe(
      "id,name,mimeType,modifiedTime,webViewLink,headRevisionId,version",
    );
    expect((await sessions())[0]).toMatchObject({
      targetId: null,
      after: { mode: "copy", size: SIZE },
    });
  });

  test("session_replace", async () => {
    await connect([DRIVE_FULL_SCOPE]);
    const r = await replace(pdf);
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(accepts.driveUploadSession(body, SIZE)).toBe(true);
    expect(body).toMatchObject({ replaces: { previousRevision: "rev1" } });
    const call = google.seen.at(-1);
    expect(call?.method).toBe("PATCH");
    expect(call?.url.pathname).toBe(`/upload/drive/v3/files/${pdf}`);
    expect(Object.fromEntries(call?.url.searchParams ?? [])).toEqual({
      uploadType: "resumable",
      supportsAllDrives: "true",
      fields: RECEIPT,
    });
    expect(call?.json).toEqual({});
    expect((await sessions())[0]).toMatchObject({
      targetId: pdf,
      after: { mode: "replace", size: SIZE },
    });
  });

  test("replace_conflict", async () => {
    await connect([DRIVE_FULL_SCOPE]);
    expect(await refusal(await replace(pdf, "rev0"))).toEqual({
      status: 409,
      error: "drive_conflict",
      message: COPY.conflict,
      currentRevision: "rev1",
      modifiedTime: "2026-12-17T00:00:00.000Z",
    });
    expect(google.seen.map((s) => s.method)).toEqual(["GET"]);
  });

  test("replace_needs_full_drive", async () => {
    expect(await refusal(await replace(pdf))).toMatchObject({
      status: 409,
      error: "drive_scope_missing",
    });
    expect(google.seen).toEqual([]);
  });

  test("replace_refusals", async () => {
    await connect([DRIVE_FULL_SCOPE]);
    add("binned", { headRevisionId: "rev1", trashed: true });
    for (const [id, status, error, message] of [
      // replace_native
      [
        `doc-${runs}`,
        400,
        "native_file_replace_unsupported",
        COPY.nativeReplace,
      ],
      ["binned", 409, "drive_file_trashed", COPY.trashed],
      // session_never_404
      ["gone", 409, "drive_file_not_found", COPY.notFound],
    ] as const)
      expect({ id, ...(await refusal(await replace(id))) }).toEqual({
        id,
        status,
        error,
        message,
      });
    expect(google.seen.map((s) => s.method)).toEqual(["GET", "GET", "GET"]);
  });

  test("session_google_404_is_409", async () => {
    await connect([DRIVE_FULL_SCOPE]);
    google.fail(/^\/upload\//, 404, "notFound");
    for (const r of [
      await open({ ...file, folderId: "gone" }),
      await replace(pdf),
    ])
      expect(await refusal(r)).toEqual({
        status: 409,
        error: "drive_file_not_found",
        message: COPY.notFound,
      });
  });

  test("session_for_another_connection_is_409", async () => {
    expect(
      await refusal(await open({ ...file, connectionId: "emc_x" })),
    ).toMatchObject({ status: 409, error: "connection_unavailable" });
    expect(google.seen).toEqual([]);
  });

  test("session_network_failure_is_503", async () => {
    deps.fetch = (() => Promise.reject(new Error("reset"))) as typeof fetch;
    expect(await refusal(await open(file))).toEqual({
      status: 503,
      error: "temporarily_unavailable",
      message: COPY.unavailable,
    });
  });

  test("forbid_on_update_file_refuses_only_a_replace", async () => {
    await connect([DRIVE_FULL_SCOPE]);
    await publish({ tool: "update_file", effect: "forbid" });
    expect(await refusal(await replace(pdf))).toMatchObject({
      status: 403,
      error: "tool_not_permitted",
    });
    expect(google.seen).toEqual([]);
    expect((await open(file)).status).toBe(200);
  });

  test("forbid_on_create_file_refuses_only_a_new_file", async () => {
    await connect([DRIVE_FULL_SCOPE]);
    await publish({ tool: "create_file", effect: "forbid" });
    expect(await refusal(await open(file))).toMatchObject({
      status: 403,
      error: "tool_not_permitted",
    });
    expect(google.seen).toEqual([]);
    expect((await replace(pdf)).status).toBe(200);
  });

  test("invalid_session_url_from_google", async () => {
    const before = (await sessions()).length;
    for (const location of [
      `https://evil.example/x?upload_id=${FAKE_UPLOAD_ID}`,
      null,
    ]) {
      google.sessionLocation(location);
      expect(await refusal(await open(file))).toEqual({
        status: 502,
        error: "invalid_upload_session",
        message: COPY.unavailable,
      });
      expect(logs).toContain("direct: google gave no usable upload session");
    }
    expect(await sessions()).toHaveLength(before);
  });

  test("session_url_never_in_logs_or_audit", async () => {
    await connect([DRIVE_FULL_SCOPE]);
    const opened = await (await open(file)).text();
    expect(opened).toContain(FAKE_UPLOAD_ID);
    expect((await replace(pdf)).status).toBe(200);
    google.sessionLocation(
      `https://evil.example/x?upload_id=${FAKE_UPLOAD_ID}`,
    );
    const refused = await (await open(file)).text();
    const rows = await db.kysely
      .selectFrom("app.audit_log")
      .selectAll()
      .execute();
    expect(rows.length).toBeGreaterThan(0);
    expect(logs.length).toBeGreaterThan(0);
    const kept = JSON.stringify([refused, logs, rows], (_, v) =>
      typeof v === "bigint" ? String(v) : v,
    );
    expect(kept).not.toContain("upload_id");
    expect(kept).not.toContain(FAKE_UPLOAD_ID);
  });

  test("invalid_session_bodies", async () => {
    const id = { fileId: pdf, baseRevision: "rev1" };
    for (const [body, fields] of [
      // file_id_with_folder_id_is_invalid
      [{ ...file, ...id, folderId: "folder1" }, "fileId"],
      [{ ...file, ...id, convertTo: SHEET }, "fileId"],
      [{ ...file, fileId: pdf }, "fileId"],
      [{ ...file, fileId: "a/b", baseRevision: "rev1" }, "fileId"],
      [{ ...file, folderId: "a/b" }, "folderId"],
      [{ ...file, convertTo: "text/plain" }, "convertTo"],
      [{ ...file, mimeType: "text/plain\r\nx: y" }, "mimeType"],
      [{ ...file, mimeType: "text/plain;\r\nx: y" }, "mimeType"],
      [{ ...file, name: "" }, "name"],
      [{ ...file, size: 0 }, "size"],
      [{ ...file, size: 1.5 }, "size"],
      [{ ...file, size: 5 * 1024 ** 4 + 1 }, "size"],
      [{}, "name, size, mimeType"],
      [[], "body"],
    ] as const)
      expect({ fields, ...(await refusal(await open(body))) }).toEqual({
        fields,
        status: 400,
        error: "invalid_payload",
        message: COPY.invalidPayload(fields),
      });
    const text = await app.request(
      new Request(
        new URL(
          "/v1/direct-uploads/google-workspace/drive-upload-sessions",
          config.publicUrl,
        ),
        {
          method: "POST",
          headers: { authorization: `Bearer ${bearer}` },
          body: "{",
        },
      ),
    );
    expect(await refusal(text)).toEqual({
      status: 400,
      error: "invalid_payload",
      message: COPY.invalidPayload("body"),
    });
    expect(google.seen).toEqual([]);
  });
});
