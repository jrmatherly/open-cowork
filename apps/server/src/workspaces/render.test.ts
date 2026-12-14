import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { WEBSEARCH_PLUGIN_JS } from "../websearch/plugin.js";
import {
  hostFor,
  ORG_SKILLS_FETCH,
  ORG_SKILLS_LIBRARY_MOUNT,
  ORG_SKILLS_MOUNT,
  orgSkillsDir,
  renderClaim,
  renderRoute,
  renderWorkspace,
  routeBackend,
  slugFor,
  type WorkspaceInput,
  workspaceSecret,
} from "./render.js";

const input: WorkspaceInput = {
  userId: "user-uuid",
  slug: "0123456789",
  domain: "example.com",
  namespace: "workspaces",
  image: "ghcr.io/example/open-cowork-workspace:1.0.0",
  issuer: "https://auth.example.com",
  oidcClientId: "ws-client-id",
  storage: "10Gi",
  modelsUrl: "https://cowork.example.com:10444/llm/v1/catalog.json",
};

// biome-ignore lint/suspicious/noExplicitAny: reads the rendered shape.
const j = (o: object): any => o;

test("slugFor is the first 10 hex of sha256(userId); hostFor prefixes ws-", () => {
  expect(slugFor("user-uuid")).toBe("aed41ea04a"); // printf user-uuid | shasum -a 256
  expect(hostFor("0123456789", "example.com")).toBe(
    "ws-0123456789.example.com",
  );
});

test("sandbox is gvisor, restricted, mode-free, on workspace storage", () => {
  const sandbox = j(renderWorkspace(input).sandbox);
  expect(sandbox.apiVersion).toBe("agents.x-k8s.io/v1beta1");
  expect(sandbox.metadata.name).toBe("ws-0123456789");
  expect(sandbox.spec.service).toBe(false);
  expect(sandbox.spec.operatingMode).toBeUndefined(); // owned by field manager open-cowork-mode (Task 7), never by this apply
  const pod = sandbox.spec.podTemplate.spec;
  expect(pod.runtimeClassName).toBe("gvisor");
  expect(pod.nodeSelector).toEqual({
    "open-cowork.dev/workspace-node": "true",
  }); // M9: only nodes with the workspace disk
  expect(pod.automountServiceAccountToken).toBe(false);
  expect(pod.enableServiceLinks).toBe(false);
  expect(pod.hostNetwork ?? false).toBe(false);
  expect(pod.securityContext).toEqual({
    runAsUser: 1000,
    runAsGroup: 1000,
    runAsNonRoot: true,
    fsGroup: 1000,
    fsGroupChangePolicy: "OnRootMismatch",
    supplementalGroups: [],
    supplementalGroupsPolicy: "Strict",
    seccompProfile: { type: "RuntimeDefault" },
  });
  const c = pod.containers[0];
  expect(c.securityContext).toEqual({
    allowPrivilegeEscalation: false,
    readOnlyRootFilesystem: true,
    capabilities: { drop: ["ALL"] },
  });
  expect(c.resources).toEqual({
    requests: { cpu: "100m", memory: "896Mi" },
    limits: { memory: "2Gi" },
  }); // no CPU limit on purpose: a gVisor sandbox (Sentry + Gofer + workload) must not be throttled. If one is ever added, it is >= 2 (P1 rulings X2).
  for (const k of [...pod.containers, ...(pod.initContainers ?? [])])
    expect(k.resources.limits.memory).toBeDefined(); // R13
  expect(c.readinessProbe.httpGet).toEqual({ path: "/health", port: 8787 });
  expect(c.env.map((e: { name: string }) => e.name).sort()).toEqual([
    "OPENCODE_DISABLE_PROJECT_CONFIG",
    "OPENCODE_MODELS_URL",
    "OPENWORK_ALLOWED_HOSTS",
    "OPENWORK_HOST_TOKEN",
    "OPENWORK_TOKEN",
  ]);
  expect(
    c.env.find(
      (e: { name: string }) => e.name === "OPENCODE_DISABLE_PROJECT_CONFIG",
    ),
  ).toEqual({ name: "OPENCODE_DISABLE_PROJECT_CONFIG", value: "1" }); // D23 residual risk: no project opencode.json reads the key files on the v1 engine
  expect(
    c.env.find((e: { name: string }) => e.name === "OPENWORK_ALLOWED_HOSTS")
      .value,
  ).toBe(
    "ws-0123456789.example.com,ws-0123456789.workspaces.svc.cluster.local",
  );
  // OpenCode v2 would otherwise fetch its model catalog from the internet.
  expect(
    c.env.find((e: { name: string }) => e.name === "OPENCODE_MODELS_URL"),
  ).toEqual({ name: "OPENCODE_MODELS_URL", value: input.modelsUrl });
  expect(c.volumeMounts).toContainEqual({ name: "data", mountPath: "/data" });
  expect(pod.volumes).toContainEqual({
    name: "data",
    persistentVolumeClaim: { claimName: "data-ws-0123456789" },
  }); // open-cowork's own claim (renderClaim)
  expect(sandbox.spec.volumeClaimTemplates).toBeUndefined(); // a template claim is garbage-collected with the Sandbox, and the field is immutable (home-cluster M9 review 2026-12-11 item 1)
  expect(sandbox.spec.podTemplate.metadata.labels).toMatchObject({
    "app.kubernetes.io/name": "open-cowork-workspace",
    "cowork/user": "0123456789",
  });
});

test("the claim is open-cowork's own PVC on workspace storage", () => {
  const claim = j(renderClaim(input));
  expect(claim).toMatchObject({
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata: {
      name: "data-ws-0123456789",
      namespace: "workspaces",
      labels: {
        "app.kubernetes.io/name": "open-cowork-workspace",
        "app.kubernetes.io/managed-by": "open-cowork",
        "cowork/user": "0123456789",
      },
    },
  });
  expect(claim.metadata.ownerReferences).toBeUndefined(); // only purge deletes it
  expect(claim.spec).toEqual({
    storageClassName: "local-path-workspaces",
    accessModes: ["ReadWriteOnce"],
    resources: { requests: { storage: "10Gi" } },
  });
});

test("service selects the user's pod", () => {
  expect(j(renderWorkspace(input).service).spec.selector).toEqual({
    "app.kubernetes.io/name": "open-cowork-workspace",
    "cowork/user": "0123456789",
  });
});

test("security policy admits only the owner's sub, from the id-token cookie", () => {
  const sp = j(renderWorkspace(input).securityPolicy);
  expect(sp.spec.authorization).toEqual({
    defaultAction: "Deny",
    rules: [
      {
        name: "owner",
        action: "Allow",
        principal: {
          jwt: {
            provider: "pocket-id",
            claims: [{ name: "sub", values: ["user-uuid"] }],
          },
        },
      },
    ],
  });
  expect(sp.spec.jwt.providers[0]).toMatchObject({
    issuer: "https://auth.example.com",
    audiences: ["ws-client-id"],
    remoteJWKS: { uri: "https://auth.example.com/.well-known/jwks.json" },
    extractFrom: { cookies: ["ws-id-token"] },
  });
  expect(sp.spec.oidc.provider).toEqual({
    issuer: "https://auth.example.com",
    authorizationEndpoint: "https://auth.example.com/authorize",
    tokenEndpoint: "https://auth.example.com/api/oidc/token",
  });
  expect(sp.spec.oidc.clientID).toBe("ws-client-id");
  expect(sp.spec.oidc.cookieNames).toEqual({ idToken: "ws-id-token" });
  expect(sp.spec.oidc.logoutPath).toBe("/_cowork/logout");
  expect(sp.spec.oidc.clientSecret).toEqual({ name: "ws-oidc" });
});

test("the security policy keeps refresh grants past the Pocket ID session", () => {
  const sp = j(renderWorkspace(input).securityPolicy);
  expect(sp.spec.oidc.scopes).toEqual([
    "openid",
    "profile",
    "email",
    "groups",
    "offline_access",
  ]);
});

test("the security policy sends only navigations to sign-in", () => {
  const { denyRedirect } = j(renderWorkspace(input).securityPolicy).spec.oidc;
  expect(denyRedirect).toEqual({
    headers: [
      {
        name: "sec-fetch-mode",
        type: "RegularExpression",
        value: "cors|no-cors|same-origin|websocket",
      },
    ],
  });
  // Envoy Gateway matches it as an RE2 SafeRegex: the whole value.
  const re = new RegExp(`^(?:${denyRedirect.headers[0].value})$`);
  for (const mode of ["cors", "no-cors", "same-origin", "websocket"])
    expect(re.test(mode)).toBe(true);
  expect(re.test("navigate")).toBe(false);
});

test("the security policy binds to the user's route", () => {
  // A policy that targets nothing leaves the host public on envoy-external.
  const { securityPolicy, route } = renderWorkspace(input);
  expect(j(securityPolicy).spec.targetRefs).toEqual([
    {
      group: "gateway.networking.k8s.io",
      kind: "HTTPRoute",
      name: j(route).metadata.name,
    },
  ]);
  expect(j(route).metadata.name).toBe("ws-0123456789");
  expect(j(route).spec.hostnames).toEqual(["ws-0123456789.example.com"]);
});

test("the secret holds every key the pod reads", () => {
  const secret = j(
    workspaceSecret(input, {
      opencodeJson: '{"a":1}',
      modelKey: "k",
      mcpToken: "m",
      openworkToken: "o",
      hostToken: "h",
    }),
  );
  const decoded = Object.fromEntries(
    Object.entries(secret.data as Record<string, string>).map(([k, v]) => [
      k,
      Buffer.from(v, "base64").toString(),
    ]),
  );
  expect(decoded).toEqual({
    "opencode.json": '{"a":1}',
    TOKEN: "k",
    COWORK_MCP_TOKEN: "m",
    OPENWORK_TOKEN: "o",
    OPENWORK_HOST_TOKEN: "h",
    "websearch-server.js": WEBSEARCH_PLUGIN_JS,
  });
  const pod = j(renderWorkspace(input).sandbox).spec.podTemplate.spec;
  const refs = pod.containers[0].env
    .filter((e: { valueFrom?: unknown }) => e.valueFrom)
    .map(
      (e: { valueFrom: { secretKeyRef: { name: string; key: string } } }) =>
        e.valueFrom.secretKeyRef,
    );
  expect(refs).toHaveLength(2);
  for (const r of refs) {
    expect(r.name).toBe(secret.metadata.name);
    expect(decoded).toHaveProperty([r.key]);
  }
  const projected = pod.volumes.find(
    (v: { name: string }) => v.name === "opencode",
  ).projected.sources[0].secret;
  expect(projected.name).toBe(secret.metadata.name);
  expect(projected.items).toHaveLength(4);
  for (const item of projected.items)
    expect(decoded).toHaveProperty([item.key]);
});

test("route backend flips between launcher and sandbox", () => {
  expect(j(renderRoute(input, "launcher")).spec.rules[0].backendRefs).toEqual([
    { name: "open-cowork", namespace: "open-cowork", port: 8080 },
  ]);
  expect(j(renderRoute(input, "sandbox")).spec.rules[0].backendRefs).toEqual([
    { name: "ws-0123456789", port: 8787 },
  ]);
  expect(j(renderRoute(input, "sandbox")).spec.parentRefs).toEqual([
    { name: "envoy-internal", namespace: "network", sectionName: "https" },
    { name: "envoy-external", namespace: "network", sectionName: "https" },
  ]);
});

test("route sends our paths to the launcher on both backends", () => {
  for (const backend of ["launcher", "sandbox"] as const) {
    const route = renderRoute(input, backend);
    const rules = j(route).spec.rules;
    const launcher = [
      { name: "open-cowork", namespace: "open-cowork", port: 8080 },
    ];
    expect(rules.slice(1)).toEqual([
      ...[
        { type: "PathPrefix", value: "/_cowork/" },
        { type: "PathPrefix", value: "/api/den/" },
        { type: "PathPrefix", value: "/api/auth/" },
        { type: "Exact", value: "/" },
      ].map((path) => ({ matches: [{ path }], backendRefs: launcher })),
      // The web UI's own /dashboard and /dashboard/apps/* stay on the backend.
      {
        matches: [
          "/dashboard/ai-gateway",
          "/dashboard/library",
          "/dashboard/members",
          "/dashboard/billing",
          "/dashboard/my-usage",
          "/dashboard/your-connections",
          "/dashboard/mcp-connections",
          "/dashboard/inference",
        ].map((value) => ({ path: { type: "PathPrefix", value } })),
        backendRefs: launcher,
      },
    ]);
    expect(routeBackend(route)).toBe(backend);
  }
});

test("every object carries the managed-by and user labels", () => {
  const all = [
    ...Object.values(renderWorkspace(input)),
    renderClaim(input),
    workspaceSecret(input, {
      opencodeJson: "{}",
      modelKey: "k",
      mcpToken: "m",
      openworkToken: "o",
      hostToken: "h",
    }),
  ];
  for (const o of all)
    expect(j(o).metadata.labels).toMatchObject({
      "app.kubernetes.io/managed-by": "open-cowork",
      "cowork/user": "0123456789",
    });
});

test("mounts the key files 0440 beside opencode.json", () => {
  const pod = j(renderWorkspace(input).sandbox).spec.podTemplate.spec;
  const projected = pod.volumes.find(
    (v: { name: string }) => v.name === "opencode",
  ).projected;
  expect(projected.defaultMode).toBe(0o440);
  expect(projected.sources[0].secret.items).toEqual([
    { key: "opencode.json", path: "opencode.json" },
    { key: "TOKEN", path: "token" },
    { key: "COWORK_MCP_TOKEN", path: "mcp-token" },
    // A Secret key cannot hold `/`; the path puts the plugin in its own directory.
    { key: "websearch-server.js", path: "websearch/server.js" },
  ]);
});

const skills = {
  repo: "https://git.example.com/org/skills.git",
  commit: "0123456789abcdef0123456789abcdef01234567",
  path: "org/skills",
};
const podOf = (i: WorkspaceInput) =>
  j(renderWorkspace(i).sandbox).spec.podTemplate.spec;

test("a workspace without org skills renders no init container", () => {
  // The Sandbox as render.ts made it before org skills (6a6a3e8), for this input. Edit the file by hand, never by -u.
  expect(renderWorkspace(input).sandbox).toEqual(
    JSON.parse(
      readFileSync(
        new URL("./sandbox-without-org-skills.json", import.meta.url),
        "utf8",
      ),
    ),
  );
  const pod = podOf(input);
  // Skills add the init container, the emptyDir and the mount, and change nothing else.
  const withSkills = podOf({ ...input, skills });
  const { initContainers: _, ...rest } = withSkills;
  expect({
    ...rest,
    volumes: rest.volumes.filter(
      (v: { name: string }) => v.name !== "org-skills",
    ),
    containers: rest.containers.map(
      (c: { volumeMounts: { name: string }[] }) => ({
        ...c,
        volumeMounts: c.volumeMounts.filter((m) => m.name !== "org-skills"),
      }),
    ),
  }).toEqual(pod);
});

test("org skills add an init container, an emptyDir and a read-only mount", () => {
  const pod = podOf({ ...input, skills });
  expect(pod.initContainers).toEqual([
    {
      name: "org-skills",
      image: input.image,
      command: ["sh", "-c", ORG_SKILLS_FETCH],
      env: [
        { name: "HOME", value: "/tmp" },
        { name: "GIT_CONFIG_GLOBAL", value: "/dev/null" },
        { name: "GIT_CONFIG_NOSYSTEM", value: "1" },
        { name: "REPO", value: skills.repo },
        { name: "SHA", value: skills.commit },
      ],
      resources: {
        requests: { cpu: "50m", memory: "128Mi" },
        limits: { memory: "512Mi" },
      },
      securityContext: pod.containers[0].securityContext,
      volumeMounts: [
        { name: "org-skills", mountPath: "/opt/org-skills" },
        { name: "tmp", mountPath: "/tmp" },
      ],
    },
  ]); // no opencode mount: the fetch never sees the keys
  // The repo and commit reach the script only through env.
  expect(ORG_SKILLS_FETCH).not.toContain(skills.repo);
  expect(ORG_SKILLS_FETCH).not.toContain(skills.commit);
  expect(pod.volumes).toContainEqual({
    name: "org-skills",
    emptyDir: { sizeLimit: "256Mi" },
  });
  expect(pod.containers[0].volumeMounts).toContainEqual({
    name: "org-skills",
    mountPath: "/opt/org-skills",
    readOnly: true,
  });
  // The same set again where openwork-server's skill list (Settings > Library) looks.
  expect(pod.containers[0].volumeMounts).toContainEqual({
    name: "org-skills",
    mountPath: "/.claude/skills",
    subPath: "repo/org/skills",
    readOnly: true,
  });
  expect(ORG_SKILLS_LIBRARY_MOUNT).toBe("/.claude/skills");
  for (const k of [...pod.containers, ...pod.initContainers])
    expect(k.resources.limits.memory).toBeDefined(); // R13
  expect(ORG_SKILLS_MOUNT).toBe("/opt/org-skills");
  expect(orgSkillsDir("skills")).toBe("/opt/org-skills/repo/skills");
});

test("the image test runs this exact fetch script", async () => {
  await expect(ORG_SKILLS_FETCH).toMatchFileSnapshot(
    "../../../../images/workspace/org-skills-fetch.test.sh",
  );
});

test("a route without the fence equals today's route", () => {
  // The route as render.ts made it before the fence (8f3d5ca), for this input. Edit the file by hand, never by -u.
  expect({
    launcher: renderRoute(input, "launcher"),
    sandbox: renderRoute(input, "sandbox"),
  }).toEqual(
    JSON.parse(
      readFileSync(
        new URL("./route-without-fence.json", import.meta.url),
        "utf8",
      ),
    ),
  );
});

const fenced = (analyticsOrigin?: string) =>
  j(renderRoute({ ...input, connectFence: { analyticsOrigin } }, "sandbox"))
    .spec.rules;

test("the fence adds, and never sets, the policy", () => {
  const [rule0, ...rest] = fenced();
  expect(rule0.filters).toHaveLength(1);
  expect(rule0.filters[0].type).toBe("ResponseHeaderModifier");
  expect(Object.keys(rule0.filters[0].responseHeaderModifier)).toEqual(["add"]);
  expect(rule0.filters[0].responseHeaderModifier.add).toEqual([
    {
      name: "content-security-policy",
      value: "connect-src 'self' blob: data:",
    },
  ]);
  for (const rule of rest) expect(rule.filters).toBeUndefined();
});

test("the fence admits the configured analytics origin", () => {
  expect(
    fenced("https://ph.example.com")[0].filters[0].responseHeaderModifier.add[0]
      .value,
  ).toBe("connect-src 'self' blob: data: https://ph.example.com");
});

test("every fence value fits the admission pattern", () => {
  for (const origin of [
    undefined,
    "https://ph.example.com",
    "https://ph.example.com:8443",
  ])
    expect(
      fenced(origin)[0].filters[0].responseHeaderModifier.add[0].value,
    ).toMatch(
      /^connect-src 'self' blob: data:( https:\/\/[a-z0-9.-]+(:[0-9]+)?)?$/,
    );
});

test("the launcher route carries no filter", () => {
  const route = j(renderRoute({ ...input, connectFence: {} }, "launcher"));
  for (const rule of route.spec.rules) expect(rule.filters).toBeUndefined();
});

test("routeBackend reads fenced routes", () => {
  for (const backend of ["launcher", "sandbox"] as const)
    expect(
      routeBackend(renderRoute({ ...input, connectFence: {} }, backend)),
    ).toBe(backend);
});
