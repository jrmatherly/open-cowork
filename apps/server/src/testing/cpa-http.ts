// Vitest-free: a fake CPA HTTP server for the models clients' tests.
type Seen = {
  method: string;
  path: string;
  auth: string | null;
  ifMatch: string | null;
  body: unknown;
};

/** CPA's management API and /v1/models in memory, with ETags on the access key list. */
export function fakeCpaHttp(
  o: {
    keys?: string[];
    failFirstPutWith?: number;
    modelsAnswers?: number[];
    status?: number;
    hang?: boolean;
  } = {},
) {
  let keys = [...(o.keys ?? [])];
  let version = 1;
  let failPut = o.failFirstPutWith;
  const answers = [...(o.modelsAnswers ?? [])];
  const seen: Seen[] = [];
  const state = {
    keys: () => keys,
    puts: 0,
    etagAtSecondRead: "",
    reads: 0,
    plans: [] as unknown[],
    lastIfMatch: null as string | null,
  };
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const text = req.method === "GET" ? "" : await req.text();
    const body = text === "" ? null : JSON.parse(text);
    seen.push({
      method: req.method,
      path: url.pathname + url.search,
      auth: req.headers.get("authorization"),
      ifMatch: req.headers.get("if-match"),
      body,
    });
    if (o.hang) {
      return new Promise<Response>((_r, reject) =>
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason),
        ),
      );
    }
    if (o.status !== undefined) return new Response("{}", { status: o.status });
    const etag = `"v${version}"`;
    if (url.pathname === "/v8/management/config/access/api-keys") {
      if (req.method === "GET") {
        state.reads += 1;
        if (state.reads === 2) state.etagAtSecondRead = etag;
        return Response.json(keys, { headers: { etag } });
      }
      state.puts += 1;
      state.lastIfMatch = req.headers.get("if-match");
      if (failPut !== undefined) {
        const status = failPut;
        failPut = undefined;
        version += 1;
        return Response.json(
          { error: "precondition_failed" },
          { status, headers: { etag: `"v${version}"` } },
        );
      }
      if (req.headers.get("if-match") !== etag)
        return new Response("{}", { status: 412 });
      keys = body as string[];
      version += 1;
      return Response.json(
        { status: "ok" },
        { headers: { etag: `"v${version}"` } },
      );
    }
    if (url.pathname === "/v1/models") {
      const status = answers.length > 0 ? (answers.shift() as number) : 200;
      return status === 200
        ? Response.json({ data: [{ id: "m1" }, { id: "m2" }] })
        : new Response("{}", { status });
    }
    if (
      url.pathname === "/v0/management/plugins/cpa-key-billing/plans" &&
      req.method === "GET"
    ) {
      return Response.json({ plans: state.plans });
    }
    if (
      url.pathname === "/v0/management/plugins/cpa-key-billing/plans" &&
      req.method === "POST"
    ) {
      return Response.json(
        { plan: { id: "plan-new", ...(body as object) } },
        { status: 201 },
      );
    }
    if (url.pathname === "/v0/management/plugins/cpa-key-billing/prices") {
      return Response.json(
        url.searchParams.getAll("model").map((m) => ({
          model_id: m,
          input_per_1m: 1,
          output_per_1m: 2,
          source: "reference",
          in_models: true,
        })),
      );
    }
    return Response.json({ ok: true });
  }) as typeof globalThis.fetch;
  return {
    fetch,
    seen,
    state,
    lastBody: (path: string) =>
      [...seen]
        .reverse()
        .find((s) =>
          s.path.startsWith(`/v0/management/plugins/cpa-key-billing${path}`),
        )?.body,
  };
}
