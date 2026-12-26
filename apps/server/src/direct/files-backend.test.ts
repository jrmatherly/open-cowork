import { listAudit } from "@open-cowork/core";
import type { Hono } from "hono";
import { beforeEach, expect, test, vi } from "vitest";
import type { AppEnv, ServerDeps } from "../deps.js";
import { compilePolicy, type Grant } from "../mcp/cedar/compile.js";
import { internalApp } from "../mcp/internal-app.js";
import { mintCliToken, mintDesktopToken, mintMcpToken } from "../mcp/tokens.js";
import { type FakeDriveFile, fakeGoogle } from "../testing/fake-google.js";
import {
  seedDesktopSession,
  seedModelKey,
  seedUser,
  U1,
} from "../testing/identity.js";
import { forEachServerEngine, makeTestDeps, request } from "../testing/kit.js";
import { seedProviders } from "../upstream/providers.js";
import { saveConnection, storeDepsOf } from "../upstream/store.js";
import { COPY } from "./copy.js";

const MIB = 1024 * 1024;
const HOST = "open-cowork-internal.open-cowork.svc.cluster.local:8081";
const PATH = "/mcp/cowork-files";
const TOOL = "gmail_draft_with_drive_files";
const DOC = "application/vnd.google-apps.document";
const FOLDER = "application/vnd.google-apps.folder";
const MESSAGE = { to: "ana@example.com", subject: "Report", body: "Hellö" };

type Result = {
  content: { type: string; text: string }[];
  isError?: boolean;
};
const refusal = (text: string): Result => ({
  content: [{ type: "text", text }],
  isError: true,
});

forEachServerEngine("cowork-files backend", ({ db, config }) => {
  const logs: string[] = [];
  let google: ReturnType<typeof fakeGoogle>;
  let deps: ServerDeps;
  let app: Hono<AppEnv>;
  let bearer: string;

  const put = (id: string, over: Partial<FakeDriveFile> = {}) => {
    google.files.set(id, {
      id,
      name: `${id}.txt`,
      mimeType: "text/plain",
      bytes: new Uint8Array(Buffer.from(`bytes of ${id}`)),
      version: "1",
      parents: ["root"],
      modifiedTime: "2026-12-17T00:00:00.000Z",
      ...over,
    });
  };
  const rpc = (method: string, params?: object, auth?: string) =>
    request(app, "POST", PATH, {
      host: HOST,
      bearer: auth,
      body: { jsonrpc: "2.0", id: 1, method, params },
    });
  const callRaw = (args: unknown, auth: string | undefined = bearer) =>
    rpc("tools/call", { name: TOOL, arguments: args }, auth);
  const call = async (fileIds: string[], over: object = {}, auth = bearer) => {
    const res = await callRaw({ ...MESSAGE, fileIds, ...over }, auth);
    expect(res.status).toBe(200);
    return ((await res.json()) as { result: Result }).result;
  };
  const drafted = async (fileIds: string[], over: object = {}) => {
    const r = await call(fileIds, over);
    expect(r.isError).toBeUndefined();
    const text = r.content[0]?.text ?? "";
    return { text, id: /draft-[\w-]+/.exec(text)?.[0] ?? "" };
  };
  /** The message headers, then each part's headers and bytes. */
  const partsOf = (i = 0) => {
    const mime = google.created[i]?.bytes.toString("latin1") ?? "";
    const boundary = /boundary="(.+)"/.exec(mime)?.[1];
    const [head = "", ...parts] = mime.split(`--${boundary}`);
    return {
      head: head.replace(/\r\n /g, " "),
      parts: parts.slice(0, -1).map((p) => {
        const [headers = "", content = ""] = p.split("\r\n\r\n");
        return { headers, bytes: Buffer.from(content, "base64") };
      }),
    };
  };
  const media = () =>
    google.seen.filter((s) => s.url.searchParams.get("alt") === "media");
  const auditOf = async (action: string, targetId: string) =>
    (await listAudit(db, { limit: 100, action })).filter(
      (r) => r.targetId === targetId,
    );
  const draftAudits = async () =>
    (await listAudit(db, { limit: 100, action: "direct.draft" })).length;

  async function publish(...more: Partial<Grant>[]): Promise<void> {
    const backends = ["google-drive", "google-gmail"];
    const compiled = compilePolicy(
      [...backends.map((backend) => ({ backend })), ...more].map(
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
      ),
      backends,
    );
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
    const mcp = {
      introspection: { clientId: "vmcp-tools", clientSecret: "intro" },
      namespace: "mcp",
      policyName: "mcp-policy",
      vmcpName: "tools",
      exchangeClientSecret: "x",
      internalPort: 8081,
    };
    deps = {
      ...makeTestDeps(
        { db, config: { ...config, mcp } },
        { log: (l) => logs.push(l) },
      ),
      fetch: google.fetch,
    };
    app = internalApp(deps);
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

  test("tools_list_has_one_tool_with_model_visibility", async () => {
    // vMCP probes with `ocw-probe`, which is no member's token.
    for (const auth of [undefined, "ocw-probe"]) {
      expect((await rpc("initialize", {}, auth)).status).toBe(200);
      expect(await (await rpc("ping", {}, auth)).json()).toMatchObject({
        result: {},
      });
      const list = (await (await rpc("tools/list", {}, auth)).json()) as {
        result: { tools: Record<string, unknown>[] };
      };
      const { tools } = list.result;
      expect(tools).toMatchObject([
        {
          name: TOOL,
          inputSchema: {
            type: "object",
            required: ["fileIds", "to", "subject", "body"],
            properties: {
              fileIds: { type: "array", minItems: 1, maxItems: 10 },
              threadId: { type: "string" },
            },
          },
          annotations: { readOnlyHint: false },
        },
      ]);
      expect(tools[0]).not.toHaveProperty("_meta");
    }
    for (const method of ["GET", "DELETE"])
      expect((await request(app, method, PATH, { host: HOST })).status).toBe(
        405,
      );
    const other = await rpc("tools/call", { name: "other" }, bearer);
    expect(await other.json()).toMatchObject({ error: { code: -32602 } });
  });

  test("absent_without_the_exchange_secret", async () => {
    const { exchangeClientSecret: _, ...mcp } = deps.config.mcp ?? {};
    app = internalApp({
      ...deps,
      config: { ...deps.config, mcp } as ServerDeps["config"],
    });
    expect((await rpc("ping")).status).toBe(404);
  });

  test("drafts_with_two_drive_files", async () => {
    // Longer than one range of 8 MiB, and every byte value.
    const big = new Uint8Array(9 * MIB).map((_, i) => i % 251);
    put("two_a", { name: "Café.bin", mimeType: "image/png", bytes: big });
    put("two_b");
    const { id, text } = await drafted(["two_a", "two_b"]);
    expect(text).toContain("Café.bin");
    expect(text).toContain(`${9 * MIB} bytes`);
    expect(text).toContain("two_b.txt");
    expect(media().map((s) => s.headers.get("range"))).toEqual([
      `bytes=0-${8 * MIB - 1}`,
      `bytes=${8 * MIB}-${9 * MIB - 1}`,
      "bytes=0-13",
    ]);
    expect(google.created).toMatchObject([
      { metadata: { message: {} }, type: "message/rfc822" },
    ]);
    const { head, parts } = partsOf();
    expect(head).toMatch(/^To: ana@example\.com\r\nSubject: Report\r\n/);
    expect(parts.map((p) => p.bytes.equals(big))).toEqual([false, true, false]);
    expect(parts[0]?.bytes.toString()).toBe("Hellö");
    expect(parts[1]?.headers).toContain("Content-Type: image/png");
    expect(parts[2]?.bytes.toString()).toBe("bytes of two_b");
    expect(await auditOf("direct.draft", id)).toMatchObject([
      {
        actorSub: U1,
        targetType: "gmail_draft",
        after: {
          attachments: 2,
          size: 9 * MIB + 14,
          fileIds: ["two_a", "two_b"],
        },
        result: "ok",
      },
    ]);
    for (const file of ["two_a", "two_b"])
      expect(await auditOf("direct.download", file)).toMatchObject([
        {
          actorSub: U1,
          targetType: "drive_file",
          after: { exported: false, format: null },
        },
      ]);
    expect(logs.join()).not.toMatch(/Café|two_b\.txt/);
  });

  test("exports_google_doc_as_pdf", async () => {
    // Drive gives a Doc a size too, which is not the size of its PDF.
    put("doc1", { name: "Plan", mimeType: DOC, size: 30 * MIB });
    const { text } = await drafted(["doc1"]);
    expect(text).toContain("Plan.pdf");
    const { parts } = partsOf();
    expect(parts[1]?.headers).toContain("Content-Type: application/pdf");
    expect(parts[1]?.headers).toContain('filename="Plan.pdf"');
    expect(parts[1]?.bytes.toString()).toBe("doc1 as application/pdf");
    expect(await auditOf("direct.download", "doc1")).toMatchObject([
      { after: { exported: true, format: "pdf" } },
    ]);
  });

  test("reply_draft_sets_reply_headers", async () => {
    put("reply_a");
    google.threads.set("t1", [
      { headers: { "Message-ID": "<a@x.test>", References: "<0@x.test>" } },
    ]);
    await drafted(["reply_a"], { threadId: "t1" });
    expect(google.created[0]?.metadata).toEqual({
      message: { threadId: "t1" },
    });
    const { head } = partsOf();
    expect(head).toContain("In-Reply-To: <a@x.test>\r\n");
    expect(head).toContain("References: <0@x.test> <a@x.test>\r\n");
    expect(await call(["reply_a"], { threadId: "gone" })).toEqual(
      refusal(COPY.threadNotFound),
    );
    // The unknown conversation is refused before a file is read.
    expect(media()).toHaveLength(1);
  });

  test("empty_file_is_attached_without_a_download", async () => {
    put("empty", { bytes: new Uint8Array() });
    expect((await drafted(["empty"])).text).toContain("0 bytes");
    expect(media()).toEqual([]);
    expect(partsOf().parts[1]?.headers).toContain('filename="empty.txt"');
    expect(partsOf().parts[1]?.bytes).toHaveLength(0);
  });

  test("odd_file_names_are_made_safe", async () => {
    const name = 'a"b\r\nBcc: eve@example.com';
    put("odd", { name });
    const { text } = await drafted(["odd"]);
    expect(text).not.toMatch(/["\r\n]/);
    const { head, parts } = partsOf();
    expect(`${head}${parts[1]?.headers}`).not.toMatch(/^Bcc:/m);
    expect(parts[1]?.bytes.toString()).toBe("bytes of odd");
    put("odd", { name, trashed: true });
    const refused = (await call(["odd"])).content[0]?.text;
    expect(refused).toContain("Bcc: eve@example.com");
    expect(refused).not.toMatch(/["\r\n]/);
  });

  test("refuses_over_25MiB_without_creating", async () => {
    const before = await draftAudits();
    put("most", { bytes: new Uint8Array(25 * MIB) });
    put("one", { bytes: new Uint8Array(1) });
    expect(await call(["most", "one"])).toEqual(
      refusal(COPY.attachment("one.txt", COPY.attachmentsTooLarge)),
    );
    // Refused by the described sizes, so nothing was downloaded.
    expect(media()).toEqual([]);
    put("video", { bytes: undefined, size: 300 * MIB });
    expect(await call(["video"])).toEqual(
      refusal(COPY.attachment("video.txt", COPY.attachmentsTooLarge)),
    );
    // An export's size is known only once it is read.
    put("doc2", { name: "Plan", mimeType: DOC });
    expect(await call(["most", "doc2"])).toEqual(
      refusal(COPY.attachment("Plan.pdf", COPY.attachmentsTooLarge)),
    );
    expect(google.created).toEqual([]);
    expect(await draftAudits()).toBe(before);
    expect(logs.join()).not.toMatch(/one\.txt|video\.txt|Plan/);
    await drafted(["most"]);
    expect(partsOf().parts[1]?.bytes).toHaveLength(25 * MIB);
  });

  test("a_file_that_cannot_be_attached_is_named_before_any_download", async () => {
    put("good");
    put("folder", { name: "Photos", mimeType: FOLDER, bytes: undefined });
    put("binned", { trashed: true });
    put("sizeless", { bytes: undefined });
    for (const [id, name, why] of [
      ["folder", "Photos", COPY.notDownloadable],
      ["binned", "binned.txt", COPY.trashed],
      ["sizeless", "sizeless.txt", COPY.notDownloadable],
      ["gone", "gone", COPY.notFound],
    ] as const)
      expect(await call(["good", id])).toEqual(
        refusal(COPY.attachment(name, why)),
      );
    expect(media()).toEqual([]);
    expect(google.created).toEqual([]);
  });

  test("a_file_not_read_whole_creates_nothing", async () => {
    put("part");
    const answers: [string, () => Response][] = [
      ["short", () => new Response("bytes", { status: 206 })],
      ["changed", () => new Response("BYTES OF part", { status: 206 })],
      [
        "broken",
        () =>
          new Response(
            new ReadableStream({
              pull: (c) => c.error(new Error("secret socket text")),
            }),
            { status: 206 },
          ),
      ],
    ];
    for (const [name, answer] of answers) {
      deps.fetch = (async (url: string, init?: RequestInit) =>
        url.includes("alt=media")
          ? answer()
          : google.fetch(url, init)) as typeof fetch;
      expect({ name, ...(await call(["part"])) }).toEqual({
        name,
        ...refusal(COPY.attachment("part.txt", COPY.fileIncomplete)),
      });
    }
    // Without a checksum the length still tells.
    put("bare", { bytes: undefined, size: 12 });
    deps.fetch = (async (url: string, init?: RequestInit) =>
      url.includes("alt=media")
        ? new Response("bytes", { status: 206 })
        : google.fetch(url, init)) as typeof fetch;
    expect(await call(["bare"])).toEqual(
      refusal(COPY.attachment("bare.txt", COPY.fileIncomplete)),
    );
    expect(google.created).toEqual([]);
  });

  test("refuses_when_download_denied", async () => {
    put("denied");
    await publish({
      backend: "google-drive",
      tool: "download_file_content",
      effect: "forbid",
    });
    expect(await call(["denied"])).toEqual(
      refusal(COPY.notPermitted("downloading Drive files")),
    );
    expect(google.seen).toEqual([]);
  });

  test("refuses_when_draft_denied", async () => {
    put("denied");
    await publish({
      backend: "google-gmail",
      tool: "create_draft",
      effect: "forbid",
    });
    expect(await call(["denied"])).toEqual(
      refusal(COPY.notPermitted("creating Gmail drafts")),
    );
    expect(google.seen).toEqual([]);
  });

  test("cli_token_is_refused", async () => {
    await seedModelKey(db, U1);
    const workspace = await mintMcpToken(db, {
      userId: U1,
      clientKind: "workspace",
      subjectRef: U1,
      scopes: ["mcp:read"],
    });
    const automation = await mintMcpToken(db, {
      userId: U1,
      clientKind: "automation",
      subjectRef: "a1",
      scopes: ["mcp:read"],
    });
    const artifact = await mintMcpToken(db, {
      userId: U1,
      clientKind: "artifact",
      subjectRef: null,
      scopes: ["mcp:read"],
    });
    for (const { token } of [
      await mintCliToken(db, U1),
      workspace,
      automation,
      artifact,
    ])
      expect(await call(["a"], {}, token)).toEqual(refusal(COPY.desktopOnly));
    for (const dead of ["ocw-probe", "ocw_m_unknown"])
      expect(await call(["a"], {}, dead)).toEqual(refusal(COPY.invalidToken));
    const bare = await rpc("tools/call", {
      name: TOOL,
      arguments: { ...MESSAGE, fileIds: ["a"] },
    });
    expect(await bare.json()).toMatchObject({
      result: refusal(COPY.invalidToken),
    });
    expect(google.seen).toEqual([]);
  });

  test("invalid_arguments_name_the_fields", async () => {
    const eleven = Array.from({ length: 11 }, (_, i) => `f${i}`);
    for (const [over, fields] of [
      [{ subject: "x\r\nBcc: a@b" }, "subject"],
      [{ to: "José <jose@example.com>" }, "to"],
      [{ to: "" }, "to"],
      [{ body: "é".repeat(128 * 1024 + 1) }, "body"],
      [{ threadId: "a/b" }, "threadId"],
      [{ fileIds: [] }, "fileIds"],
      [{ fileIds: eleven }, "fileIds"],
      [{ fileIds: ["a/b"] }, "fileIds"],
      // Dropping it would leave someone out of the mail.
      [{ cc: "bo@example.com" }, "arguments"],
    ] as const)
      expect({ fields, ...(await call(["a"], over)) }).toEqual({
        fields,
        ...refusal(COPY.invalidPayload(fields)),
      });
    for (const raw of ["{", undefined, []])
      expect(await (await callRaw(raw)).json()).toMatchObject({
        result: refusal(COPY.invalidPayload("arguments")),
      });
    expect(google.seen).toEqual([]);
    // vMCP's composite steps send the arguments as JSON text.
    put("text");
    const args = JSON.stringify({ ...MESSAGE, fileIds: ["text"] });
    expect((await callRaw(args)).status).toBe(200);
    expect(google.created).toHaveLength(1);
  });

  test("second_call_while_busy_is_refused", async () => {
    put("held");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    deps.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("alt=media")) {
        started.resolve();
        await release.promise;
      }
      return google.fetch(url, init);
    }) as typeof fetch;
    const first = drafted(["held"]);
    await started.promise;
    const seen = google.seen.length;
    expect(await call(["held"])).toEqual(refusal(COPY.busy));
    expect(google.seen).toHaveLength(seen);
    release.resolve();
    await first;
    await drafted(["held"]);
    expect(google.created).toHaveLength(2);
  });

  test("a_non_desktop_call_while_busy_is_told_desktop_only", async () => {
    await seedModelKey(db, U1);
    const workspace = await mintMcpToken(db, {
      userId: U1,
      clientKind: "workspace",
      subjectRef: U1,
      scopes: ["mcp:read"],
    });
    put("held");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    deps.fetch = (async (url: string, init?: RequestInit) => {
      if (url.includes("alt=media")) {
        started.resolve();
        await release.promise;
      }
      return google.fetch(url, init);
    }) as typeof fetch;
    const first = drafted(["held"]);
    await started.promise;
    for (const { token } of [await mintCliToken(db, U1), workspace])
      expect(await call(["held"], {}, token)).toEqual(
        refusal(COPY.desktopOnly),
      );
    release.resolve();
    await first;
    expect(google.created).toHaveLength(1);
  });

  test("a_refusal_and_a_fault_both_release_the_flag", async () => {
    put("after");
    expect((await call(["gone"])).isError).toBe(true);
    await drafted(["after"]);
    put("fault");
    const working = deps.db;
    deps.fetch = (async (url: string, init?: RequestInit) => {
      const r = await google.fetch(url, init);
      deps.db = {
        get kysely(): never {
          throw new Error("secret database text");
        },
      } as unknown as ServerDeps["db"];
      return r;
    }) as typeof fetch;
    const res = await callRaw({ ...MESSAGE, fileIds: ["fault"] });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal_error" });
    expect(logs.join()).not.toContain("secret");
    expect(google.created).toHaveLength(1);
    deps.db = working;
    deps.fetch = google.fetch;
    await drafted(["after"]);
  });

  test("a_policy_that_cannot_be_read_is_logged_and_hides_why", async () => {
    await db.kysely
      .updateTable("app.mcp_policy_versions")
      .set({ cedar_text: "secret broken policy" })
      .execute();
    const res = await callRaw({ ...MESSAGE, fileIds: ["a"] });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal_error" });
    expect(logs.join()).toContain("error: internal POST");
    expect(logs.join()).not.toContain("secret");
    expect(google.seen).toEqual([]);
  });

  test("unconfirmed_draft_says_to_check_gmail", async () => {
    put("maybe");
    google.fail(/^\/upload\/gmail/, 500);
    expect(await call(["maybe"])).toEqual(refusal(COPY.draftUnconfirmed));
  });

  test("the_message_is_streamed_and_every_google_call_has_a_time_limit", async () => {
    put("slow");
    const bodies: unknown[] = [];
    deps.fetch = (async (url: string, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      if (init?.method === "POST") bodies.push(init.body);
      return google.fetch(url, init);
    }) as typeof fetch;
    await drafted(["slow"]);
    // One whole buffer of 35 MiB here is copied by `fetch`, which got the server OOM-killed.
    expect(bodies).toEqual([expect.any(ReadableStream)]);
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(AbortSignal.abort());
    try {
      expect((await call(["slow"])).isError).toBe(true);
    } finally {
      timeout.mockRestore();
    }
    expect(google.created).toHaveLength(1);
  });

  test("a_caller_that_leaves_ends_the_google_call_and_gets_no_draft", async () => {
    put("left", { bytes: new Uint8Array(9 * MIB) });
    for (const [during, downloads] of [
      ["alt=media", 1],
      ["/upload/gmail", 2],
    ] as const) {
      google.seen.length = 0;
      const gone = new AbortController();
      let sent = 0;
      deps.fetch = (async (url: string, init?: RequestInit) => {
        if (url.includes("alt=media")) sent++;
        if (url.includes(during)) gone.abort();
        init?.signal?.throwIfAborted();
        return google.fetch(url, init);
      }) as typeof fetch;
      await app.request(
        new Request(`http://${HOST}${PATH}`, {
          method: "POST",
          headers: { authorization: `Bearer ${bearer}` },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: TOOL,
              arguments: { ...MESSAGE, fileIds: ["left"] },
            },
          }),
          signal: gone.signal,
        }),
      );
      expect({ during, sent }).toEqual({ during, sent: downloads });
      expect(google.created).toEqual([]);
    }
    deps.fetch = google.fetch;
    await drafted(["left"]);
  });
});
