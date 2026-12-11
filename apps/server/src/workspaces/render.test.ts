import { expect, test } from "vitest";
import {
  hostFor,
  renderClaim,
  renderRoute,
  renderWorkspace,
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
    requests: { cpu: "100m", memory: "768Mi" },
    limits: { memory: "2Gi" },
  }); // no CPU limit on purpose: a gVisor sandbox (Sentry + Gofer + workload) must not be throttled. If one is ever added, it is >= 2 (P1 rulings X2).
  for (const k of [...pod.containers, ...(pod.initContainers ?? [])])
    expect(k.resources.limits.memory).toBeDefined(); // R13
  expect(c.readinessProbe.httpGet).toEqual({ path: "/health", port: 8787 });
  expect(c.env.map((e: { name: string }) => e.name).sort()).toEqual([
    "COWORK_MCP_TOKEN",
    "OPENCODE_DISABLE_PROJECT_CONFIG",
    "OPENWORK_ALLOWED_HOSTS",
    "OPENWORK_HOST_TOKEN",
    "OPENWORK_TOKEN",
    "TOKEN",
  ]);
  expect(
    c.env.find(
      (e: { name: string }) => e.name === "OPENCODE_DISABLE_PROJECT_CONFIG",
    ),
  ).toEqual({ name: "OPENCODE_DISABLE_PROJECT_CONFIG", value: "1" }); // D23 residual risk: no project opencode.json reads {env:TOKEN}
  expect(
    c.env.find((e: { name: string }) => e.name === "OPENWORK_ALLOWED_HOSTS")
      .value,
  ).toBe(
    "ws-0123456789.example.com,ws-0123456789.workspaces.svc.cluster.local",
  );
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
  expect(sp.spec.oidc.cookieNames).toEqual({ idToken: "ws-id-token" });
  expect(sp.spec.oidc.logoutPath).toBe("/_cowork/logout");
  expect(sp.spec.oidc.clientSecret).toEqual({ name: "ws-oidc" });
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
