import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { listAudit } from "@open-cowork/core";
import type { Hono } from "hono";
import { HonoRequest } from "hono/request";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AppEnv, ServerDeps } from "../deps.js";
import { createApp } from "../http/app.js";
import { compilePolicy, type Grant } from "../mcp/cedar/compile.js";
import { mintDesktopToken } from "../mcp/tokens.js";
import { fakeGoogle } from "../testing/fake-google.js";
import { seedDesktopSession, seedUser, U1 } from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps } from "../testing/kit.js";
import { seedProviders } from "../upstream/providers.js";
import { saveConnection, storeDepsOf } from "../upstream/store.js";
import { COPY } from "./copy.js";

const MIB = 1024 * 1024;
const FILES = "/v1/direct-uploads/google-workspace/drive-files";
const DRAFTS = "/v1/direct-uploads/google-workspace/gmail-drafts";
const PATHS = [FILES, DRAFTS];
const PNG = new File([new Uint8Array([0, 255, 13, 10, 45, 45])], "Café.png", {
  type: "image/png",
});
const CSV = new File(["a,b\r\n1,2\r\n"], "data.csv", { type: "text/csv" });
const PAYLOAD = { to: "ana@example.com", subject: "Report", body: "Hello" };
const sized = (bytes: number) => new File([new Uint8Array(bytes)], "big.bin");

forEachServerEngine("direct Google multipart", ({ db, config }) => {
  const logs: string[] = [];
  let google: ReturnType<typeof fakeGoogle>;
  let deps: ServerDeps;
  let app: Hono<AppEnv>;
  let bearer: string;

  const formOf = (files: File[], fields: Record<string, string> = {}) => {
    const form = new FormData();
    for (const f of files) form.append("file", f);
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    return form;
  };
  const draftForm = (over: object = {}, files = [CSV]) =>
    formOf(files, { payload: JSON.stringify({ ...PAYLOAD, ...over }) });

  /** As the desktop sends it: the whole form, its length and a bearer. */
  async function upload(
    path: string,
    form?: FormData,
    auth = bearer,
  ): Promise<{ req: Request; res: Response }> {
    const encoded = new Response(form);
    const body = form && (await encoded.arrayBuffer());
    const req = new Request(new URL(path, config.publicUrl), {
      method: "POST",
      headers: {
        "content-length": String(body?.byteLength ?? 0),
        ...(form && {
          "content-type": encoded.headers.get("content-type") ?? "",
        }),
        ...(auth && { authorization: `Bearer ${auth}` }),
      },
      body,
    });
    return { req, res: await app.request(req) };
  }
  const refusal = async (r: Response) => ({
    status: r.status,
    ...((await r.json()) as { error: string; message?: string }),
  });
  const refused = async (path: string, form?: FormData, auth?: string) =>
    refusal((await upload(path, form, auth)).res);
  const invalid = (fields: string) => ({
    status: 400,
    error: "invalid_payload",
    message: COPY.invalidPayload(fields),
  });
  const tooLarge = {
    status: 413,
    error: "payload_too_large",
    message: COPY.tooLargeUpload,
  };
  const audits = (action: string) => listAudit(db, { limit: 100, action });
  const creates = () => google.seen.filter((s) => s.method === "POST");
  const mimeOf = (i = 0) => google.created[i]?.bytes.toString() ?? "";

  async function publish(...more: Partial<Grant>[]): Promise<void> {
    const backends = ["google-drive", "google-gmail"];
    const grants = [...backends.map((backend) => ({ backend })), ...more].map(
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
    const compiled = compilePolicy(grants, backends);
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
  const DRAFT = { backend: "google-gmail", tool: "create_draft" };
  const CREATE = { backend: "google-drive", tool: "create_file" };
  const forbid = (...tools: Partial<Grant>[]) =>
    publish(...tools.map((t): Partial<Grant> => ({ ...t, effect: "forbid" })));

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
    const mcp = {
      introspection: { clientId: "vmcp-tools", clientSecret: "intro" },
      namespace: "mcp",
      policyName: "mcp-policy",
      vmcpName: "tools",
      internalPort: 8081,
    };
    deps = {
      ...makeTestDeps(
        { db, config: { ...config, mcp } },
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
    ({ token: bearer } = await mintDesktopToken(
      db,
      U1,
      await seedDesktopSession(db, U1),
      ["mcp:read"],
    ));
  });
  afterEach(() => void vi.restoreAllMocks());

  test("drive_files_creates_one_file", async () => {
    const { res } = await upload(
      FILES,
      formOf([PNG], { folderId: "folder1", connectionId: "google-workspace" }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { file: { id: string } };
    const id = body.file.id;
    expect(body).toEqual({
      ok: true,
      file: {
        id,
        name: "Café.png",
        mimeType: "image/png",
        webViewLink: `https://drive.example.test/${id}`,
      },
    });
    expect(google.seen).toHaveLength(1);
    const [call] = google.seen;
    expect(call?.url.origin).toBe("https://www.googleapis.com");
    expect(call?.url.pathname).toBe("/upload/drive/v3/files");
    expect(Object.fromEntries(call?.url.searchParams ?? [])).toEqual({
      uploadType: "multipart",
      supportsAllDrives: "true",
      fields:
        "id,name,mimeType,modifiedTime,webViewLink,size,md5Checksum,headRevisionId,version",
    });
    expect(call?.headers.get("authorization")).toBe("Bearer google-access");
    expect(google.created).toMatchObject([
      {
        metadata: { name: "Café.png", parents: ["folder1"] },
        type: "image/png",
      },
    ]);
    expect(
      google.created[0]?.bytes.equals(new Uint8Array(await PNG.arrayBuffer())),
    ).toBe(true);
    const rows = (await audits("direct.upload")).filter(
      (r) => r.targetId === id,
    );
    expect(rows).toMatchObject([
      {
        actorSub: U1,
        targetType: "drive_file",
        after: { size: PNG.size },
        result: "ok",
      },
    ]);
    expect(JSON.stringify([rows[0]?.after, logs])).not.toContain("Café");
  });

  test("drive_files_without_folder_names_no_parent_or_type", async () => {
    const odd = new File(["x"], "a.bin", { type: "not a type" });
    expect((await upload(FILES, formOf([odd]))).res.status).toBe(200);
    expect(google.created[0]).toMatchObject({
      metadata: { name: "a.bin" },
      type: "application/octet-stream",
    });
    expect(google.created[0]?.metadata).not.toHaveProperty("parents");
    expect(google.created[0]?.metadata).not.toHaveProperty("mimeType");
  });

  test("drive_files_needs_exactly_one_file", async () => {
    for (const form of [
      undefined,
      formOf([]),
      formOf([PNG, CSV]),
      formOf([], { file: "text" }),
    ])
      expect(await refused(FILES, form)).toEqual(invalid("file"));
    expect(google.seen).toEqual([]);
  });

  test("drive_files_refusals", async () => {
    expect(await refused(FILES, formOf([CSV], { folderId: "a/b" }))).toEqual(
      invalid("folderId"),
    );
    expect(
      await refused(FILES, formOf([CSV], { connectionId: "emc_1" })),
    ).toEqual({
      status: 409,
      error: "connection_unavailable",
      message: COPY.connection,
    });
    await forbid(CREATE);
    expect(await refused(FILES, formOf([CSV]))).toMatchObject({
      status: 403,
      error: "tool_not_permitted",
    });
    expect(google.seen).toEqual([]);
  });

  test("gmail_draft_with_two_attachments", async () => {
    google.threads.set("t1", [{ headers: { "Message-ID": "<a@x.test>" } }]);
    const before = (await audits("direct.draft")).length;
    const { res } = await upload(
      DRAFTS,
      draftForm({ cc: "bo@example.com", threadId: "t1", body: "Hellö" }, [
        PNG,
        CSV,
      ]),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { draft: { id: string } };
    expect(body).toEqual({
      ok: true,
      draft: {
        id: expect.stringMatching(/^draft-/),
        messageId: expect.stringMatching(/^message-/),
        threadId: "t1",
      },
    });
    const [post] = creates();
    expect(post?.url.href).toBe(
      "https://gmail.googleapis.com/upload/gmail/v1/users/me/drafts?uploadType=multipart",
    );
    expect(google.created).toMatchObject([
      { metadata: { message: { threadId: "t1" } }, type: "message/rfc822" },
    ]);
    const mime = mimeOf();
    expect(mime).toMatch(/^To: ana@example\.com\r\nCc: bo@example\.com\r\n/);
    const boundary = /boundary="(.+)"/.exec(mime)?.[1];
    const parts = mime
      .split(`--${boundary}`)
      .slice(1, -1)
      .map((p) => Buffer.from(p.split("\r\n\r\n")[1] ?? "", "base64"));
    expect(parts).toEqual([
      Buffer.from("Hellö"),
      Buffer.from(await PNG.arrayBuffer()),
      Buffer.from(await CSV.arrayBuffer()),
    ]);
    const rows = await audits("direct.draft");
    expect(rows).toHaveLength(before + 1);
    expect(rows[0]).toMatchObject({
      actorSub: U1,
      targetType: "gmail_draft",
      targetId: body.draft.id,
      after: { attachments: 2, size: PNG.size + CSV.size },
      result: "ok",
    });
  });

  test("draft_without_thread_looks_nothing_up", async () => {
    expect((await upload(DRAFTS, draftForm())).res.status).toBe(200);
    expect(google.seen).toHaveLength(1);
    expect(google.created[0]?.metadata).toEqual({ message: {} });
    expect(mimeOf()).not.toMatch(/^(In-Reply-To|References|Cc|Bcc):/m);
  });

  test("draft_invalid_payloads", async () => {
    const many = Array.from({ length: 11 }, () => CSV);
    for (const [form, fields] of [
      // draft_refuses_header_injection
      [draftForm({ subject: "x\r\nBcc: a@b" }), "subject"],
      [draftForm({ to: "a@b\nBcc: c@d" }), "to"],
      // non_ascii_recipient_is_400
      [draftForm({ to: "José <jose@example.com>" }), "to"],
      [draftForm({ cc: "é@example.com", bcc: "é@example.com" }), "cc, bcc"],
      // body_over_256_kib_is_400
      [draftForm({ body: "a".repeat(256 * 1024 + 1) }), "body"],
      [draftForm({ body: "é".repeat(128 * 1024 + 1) }), "body"],
      [draftForm({ to: "" }), "to"],
      [draftForm({ to: `a@b,${" ".repeat(4000)}` }), "to"],
      [draftForm({ subject: "a".repeat(999) }), "subject"],
      [draftForm({ threadId: "a/b" }), "threadId"],
      [draftForm({}, []), "file"],
      [draftForm({}, many), "file"],
      [formOf([CSV]), "payload"],
      [formOf([CSV], { payload: "{" }), "payload"],
      [formOf([CSV], { payload: "[]" }), "payload"],
    ] as const)
      expect({ fields, ...(await refused(DRAFTS, form)) }).toEqual({
        fields,
        ...invalid(fields),
      });
    expect(google.seen).toEqual([]);
    // body_of_256_kib_is_accepted
    const largest = draftForm({ body: "a".repeat(256 * 1024) });
    expect((await upload(DRAFTS, largest)).res.status).toBe(200);
  });

  test("file_name_with_a_line_break_is_400", async () => {
    // FormData escapes a line break as %0A, and the form parser turns it back.
    const named = new File(["x"], "a\nBcc: eve@example.com");
    expect(await refused(DRAFTS, draftForm({}, [named]))).toEqual(
      invalid("file"),
    );
    expect(google.seen).toEqual([]);
  });

  test("a_body_that_is_no_form_is_400_after_it_is_read", async () => {
    for (const type of ["application/json", "multipart/form-data; boundary=x"])
      for (const path of PATHS) {
        const req = new Request(new URL(path, config.publicUrl), {
          method: "POST",
          headers: {
            authorization: `Bearer ${bearer}`,
            "content-type": type,
            "content-length": "3",
          },
          body: "abc",
        });
        expect(await refusal(await app.request(req))).toMatchObject({
          status: 400,
          error: "invalid_payload",
        });
        expect(req.bodyUsed).toBe(true);
      }
  });

  test("multipart_over_limit_is_413", async () => {
    for (const [path, form] of [
      [FILES, formOf([sized(5 * MIB)])],
      [DRAFTS, draftForm({}, [sized(5 * MIB)])],
    ] as const) {
      const { req, res } = await upload(path, form);
      expect(await refusal(res)).toEqual(tooLarge);
      expect(req.bodyUsed).toBe(true);
    }
    // The whole body counts, not only the files, and only once the caller is known.
    const padded = () => formOf([CSV], { pad: "x".repeat(5 * MIB) });
    expect(await refused(FILES, padded())).toEqual(tooLarge);
    expect(await refused(FILES, padded(), "")).toMatchObject({ status: 401 });
    expect(google.seen).toEqual([]);
  });

  test("files_over_4_mib_is_413", async () => {
    const half = sized(2 * MIB);
    expect(await refused(FILES, formOf([sized(4 * MIB + 1)]))).toEqual(
      tooLarge,
    );
    expect(
      await refused(DRAFTS, draftForm({}, [half, half, sized(1)])),
    ).toEqual(tooLarge);
    expect(google.seen).toEqual([]);
    expect((await upload(FILES, formOf([sized(4 * MIB)]))).res.status).toBe(
      200,
    );
    expect((await upload(DRAFTS, draftForm({}, [half, half]))).res.status).toBe(
      200,
    );
  });

  test("unconfirmed_creates", async () => {
    const answers: [string, () => Promise<Response>][] = [
      // upload_unconfirmed_on_google_5xx
      ["500", async () => new Response("google text", { status: 500 })],
      ["503", async () => new Response("google text", { status: 503 })],
      ["reset", () => Promise.reject(new Error("reset"))],
      ["no id", async () => Response.json({ name: "a" })],
      ["no JSON", async () => new Response("google text")],
    ];
    const before = [
      ...(await audits("direct.upload")),
      ...(await audits("direct.draft")),
    ].length;
    for (const [name, answer] of answers) {
      deps.fetch = answer as typeof fetch;
      expect({ name, ...(await refused(FILES, formOf([CSV]))) }).toEqual({
        name,
        status: 502,
        error: "drive_upload_unconfirmed",
        message: COPY.uploadUnconfirmed,
      });
      expect({ name, ...(await refused(DRAFTS, draftForm())) }).toEqual({
        name,
        status: 502,
        error: "gmail_draft_unconfirmed",
        message: COPY.draftUnconfirmed,
      });
    }
    expect([
      ...(await audits("direct.upload")),
      ...(await audits("direct.draft")),
    ]).toHaveLength(before);
  });

  test("google_4xx_is_a_certain_refusal", async () => {
    google.fail(/^\/upload\/drive/, 403, "storageQuotaExceeded");
    expect(await refused(FILES, formOf([CSV]))).toEqual({
      status: 409,
      error: "drive_storage_full",
      message: COPY.storageFull,
    });
    for (const [status, reason, answer] of [
      [
        429,
        "rateLimitExceeded",
        [503, "temporarily_unavailable", COPY.unavailable],
      ],
      // A bad address, for one: trying again would not help.
      [400, "invalidArgument", [502, "google_api_error", COPY.googleRefused]],
      [403, "domainPolicy", [403, "gmail_access_denied", COPY.gmailRefused]],
    ] as const) {
      google = fakeGoogle();
      google.fail(/^\/upload\/gmail/, status, reason);
      deps.fetch = google.fetch;
      const [code, error, message] = answer;
      expect(await refused(DRAFTS, draftForm())).toEqual({
        status: code,
        error,
        message,
      });
    }
  });

  test("draft_policy_deny_sends_nothing", async () => {
    await forbid(DRAFT);
    expect(await refused(DRAFTS, draftForm())).toMatchObject({
      status: 403,
      error: "tool_not_permitted",
    });
    expect(google.seen).toEqual([]);
    expect((await upload(FILES, formOf([CSV]))).res.status).toBe(200);
  });

  test("reply_draft_sets_reply_headers", async () => {
    google.threads.set("t1", [
      { headers: { "Message-ID": "<first@x.test>" } },
      {
        headers: {
          "Message-Id": "<last@x.test>",
          References: "<first@x.test>\r\n <second@x.test>",
        },
      },
      // An earlier reply we drafted and nobody has sent.
      { labelIds: ["DRAFT"], headers: { "Message-ID": "<unsent@x.test>" } },
    ]);
    const { res } = await upload(DRAFTS, draftForm({ threadId: "t1" }));
    expect(res.status).toBe(200);
    const [lookup] = google.seen;
    expect(lookup?.url.href).toBe(
      "https://gmail.googleapis.com/gmail/v1/users/me/threads/t1?format=metadata&metadataHeaders=Message-ID&metadataHeaders=References",
    );
    const headers = mimeOf().replace(/\r\n /g, " ").split("\r\n");
    expect(headers).toContain("In-Reply-To: <last@x.test>");
    expect(headers).toContain(
      "References: <first@x.test> <second@x.test> <last@x.test>",
    );
    expect(headers).toContain("Subject: Report");
  });

  test("failed_thread_lookup_creates_no_draft", async () => {
    google.threads.set("empty", []);
    google.threads.set("bare", [{ headers: {} }]);
    // unknown_thread_is_409
    expect(await refused(DRAFTS, draftForm({ threadId: "gone" }))).toEqual({
      status: 409,
      error: "gmail_thread_not_found",
      message: COPY.threadNotFound,
    });
    for (const threadId of ["empty", "bare"])
      expect(await refused(DRAFTS, draftForm({ threadId }))).toEqual({
        status: 502,
        error: "google_api_error",
        message: COPY.unavailable,
      });
    google.fail(/threads/, 500);
    // Nothing was created yet, so this failure is certain.
    expect(await refused(DRAFTS, draftForm({ threadId: "t1" }))).toMatchObject({
      status: 503,
      error: "temporarily_unavailable",
    });
    expect(creates()).toEqual([]);
  });

  test("draft_call_404_is_409", async () => {
    google.threads.set("t1", [{ headers: { "Message-ID": "<a@x.test>" } }]);
    google.fail(/^\/upload\/gmail/, 404, "notFound");
    expect(await refused(DRAFTS, draftForm({ threadId: "t1" }))).toMatchObject({
      status: 409,
      error: "gmail_thread_not_found",
    });
  });

  test("audit_failure_after_google_still_200", async () => {
    const working = deps.db;
    deps.fetch = (async (input: string, init?: RequestInit) => {
      const r = await google.fetch(input, init);
      deps.db = {
        get kysely(): never {
          throw new Error("secret database text");
        },
      } as unknown as ServerDeps["db"];
      return r;
    }) as typeof fetch;
    for (const [path, form] of [
      [FILES, formOf([CSV])],
      [DRAFTS, draftForm()],
    ] as const) {
      deps.db = working;
      logs.length = 0;
      expect((await upload(path, form)).res.status).toBe(200);
      expect(logs.filter((l) => l.startsWith("direct: no audit row"))).toEqual([
        expect.stringMatching(/ for direct\.(upload|draft) \S+: Error$/),
      ]);
      expect(logs.join()).not.toContain("secret");
    }
    expect(google.created).toHaveLength(2);
  });

  test("refused_multipart_is_not_parsed", async () => {
    const parse = vi.spyOn(HonoRequest.prototype, "parseBody");
    await forbid(DRAFT, CREATE);
    for (const path of PATHS) {
      const form = draftForm({}, [sized(MIB)]);
      for (const [auth, status] of [
        ["", 401],
        [bearer, 403],
      ] as const) {
        const { req, res } = await upload(path, form, auth);
        expect(res.status).toBe(status);
        expect(req.bodyUsed).toBe(true);
      }
    }
    expect(parse).not.toHaveBeenCalled();
  });

  test("empty_post_without_bearer_is_401", async () => {
    for (const path of PATHS)
      expect(await refused(path, undefined, "")).toEqual({
        status: 401,
        error: "invalid_token",
        message: COPY.invalidToken,
      });
  });

  test("multipart_refusal_does_not_reset", async () => {
    // On a real socket. `chunked` sends no Content-Length.
    const server = serve({
      fetch: (r) => app.fetch(r),
      port: 0,
      hostname: "127.0.0.1",
    });
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    // `fetch` sends the address as Host, whatever the headers say.
    const publicUrl = `http://127.0.0.1:${port}`;
    app = createApp({ ...deps, config: { ...deps.config, publicUrl } });
    const post = async (form: FormData, auth: string, chunked: boolean) => {
      const encoded = new Response(form);
      const type = encoded.headers.get("content-type") ?? "";
      const r = await fetch(`${publicUrl}${DRAFTS}`, {
        method: "POST",
        headers: {
          "content-type": type,
          ...(auth && { authorization: `Bearer ${auth}` }),
        },
        ...(chunked
          ? { body: encoded.body, duplex: "half" }
          : { body: await encoded.arrayBuffer() }),
      } as RequestInit);
      return refusal(r);
    };
    try {
      for (const chunked of [false, true]) {
        // An upload of this size must state it.
        const unsized = { status: 411, error: "length_required" };
        for (let i = 0; i < 50; i++)
          expect(
            await post(draftForm({}, [sized(MIB)]), "", chunked),
          ).toMatchObject(
            chunked ? unsized : { status: 401, error: "invalid_token" },
          );
        expect(
          await post(draftForm({}, [sized(5 * MIB)]), bearer, chunked),
        ).toMatchObject(chunked ? unsized : tooLarge);
        expect(await post(draftForm(), bearer, chunked)).toMatchObject({
          status: 200,
          ok: true,
        });
      }
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
