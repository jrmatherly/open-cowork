import { createHash } from "node:crypto";
import { WEBSEARCH_PLUGIN_JS } from "../websearch/plugin.js";

export type WorkspaceInput = {
  userId: string;
  slug: string;
  domain: string;
  namespace: string;
  image: string;
  /** config.pocketId.issuer */
  issuer: string;
  oidcClientId: string;
  storage: string;
  /** OPENCODE_MODELS_URL: points OpenCode v2's catalog fetch at the org gateway, never the internet; an error answer is fine. */
  modelsUrl: string;
  /** config.workspaces.skills; absent renders no fetch. */
  skills?: { repo: string; commit: string; path: string };
  /** WORKSPACE_CONNECT_FENCE on; absent renders the route without a policy. */
  connectFence?: { analyticsOrigin?: string };
};

export type WorkspaceObjects = {
  sandbox: object;
  service: object;
  securityPolicy: object;
  route: object;
};

export type WorkspaceSecretData = {
  opencodeJson: string;
  modelKey: string;
  mcpToken: string;
  openworkToken: string;
  hostToken: string;
};

const PORT = 8787;

/** Where the pod mounts its Secret: `opencode.json`, the two key files and the web search plugin. */
export const OPENCODE_DIR = "/etc/opencode";
export const KEY_FILE = "token";
export const MCP_TOKEN_FILE = "mcp-token";
export const WEBSEARCH_DIR = `${OPENCODE_DIR}/websearch`;
const WEBSEARCH_KEY = "websearch-server.js";

/** The init container's emptyDir, read-only in the workspace container. */
export const ORG_SKILLS_MOUNT = "/opt/org-skills";
export const orgSkillsDir = (path: string) =>
  `${ORG_SKILLS_MOUNT}/repo/${path}`;
/**
 * openwork-server lists skills from `.claude/skills` in the workspace's ancestors (Settings > Library); the engine never reads it.
 * The workspace image's `skill-read-only` edit (images/workspace/patch-web-ui.mjs) and test.sh name the same path.
 */
export const ORG_SKILLS_LIBRARY_MOUNT = "/.claude/skills";

/**
 * The init container's script. It reads the repo and commit from env (REPO, SHA), never from its own text.
 * images/workspace/test.sh runs a vitest snapshot of it (org-skills-fetch.test.sh).
 */
export const ORG_SKILLS_FETCH = `# shellcheck shell=sh
# Fail open: a workspace without org skills beats a workspace that does not start.
fetch() {
  rm -rf ${ORG_SKILLS_MOUNT}/repo
  # The volume root is root:1000 (fsGroup), which git refuses as "dubious ownership"; uid 1000 owns a subdirectory.
  git init -q ${ORG_SKILLS_MOUNT}/repo && cd ${ORG_SKILLS_MOUNT}/repo &&
    timeout 60 git -c protocol.version=2 fetch -q --depth 1 "$REPO" "$SHA" &&
    git -c advice.detachedHead=false checkout -q FETCH_HEAD &&
    [ "$(git rev-parse HEAD)" = "$SHA" ] && rm -rf .git
}
if ! fetch; then
  cd / && rm -rf ${ORG_SKILLS_MOUNT}/repo
  echo "org-skills: could not fetch $SHA; starting without org skills" >&2
fi
exit 0
`;

/** Task 7's server-side apply must name the same container, or the pod gets two. */
export const WORKSPACE_CONTAINER = "workspace";

// home-cluster contract (P7 Task 3 Step 3a): the dedicated workspace disk.
export const WORKSPACE_NODE = { "open-cowork.dev/workspace-node": "true" };
export const WORKSPACE_STORAGE_CLASS = "local-path-workspaces";

/** The first 10 hex characters of sha256(userId): the user's name in every workspace object. */
export function slugFor(userId: string): string {
  return createHash("sha256").update(userId).digest("hex").slice(0, 10);
}

export function hostFor(slug: string, domain: string): string {
  return `ws-${slug}.${domain}`;
}

/** The name of every per-user object: Sandbox, pod, Service, Secret, route and policy. */
export const workspaceName = (slug: string) => `ws-${slug}`;
export const claimName = (slug: string) => `data-${workspaceName(slug)}`;

/** The pod's openwork-server health check, through its Service. */
export const healthUrl = (slug: string, namespace: string) =>
  `${podOrigin(slug, namespace)}/health`;

/** The pod's openwork-server through its Service, which the reaper probes without passing Envoy. */
export const podOrigin = (slug: string, namespace: string) =>
  `http://${workspaceName(slug)}.${namespace}.svc.cluster.local:${PORT}`;

const LAUNCHER = { name: "open-cowork", namespace: "open-cowork", port: 8080 };

/** Paths on a `ws-` host that open-cowork answers even while the Sandbox serves the rest. */
const LAUNCHER_PATHS = [
  { type: "PathPrefix", value: "/_cowork/" },
  { type: "PathPrefix", value: "/api/den/" },
  { type: "PathPrefix", value: "/api/auth/" },
  // The enter page signs the web UI in; the client's own "Sign in" goes to `/?webAuth=1…`.
  { type: "Exact", value: "/" },
] as const;

/**
 * The Den dashboard pages the web UI links to on its Den base URL (MIT client
 * `den-dashboard-links.ts`, `den.ts` at v0.18.82). `/dashboard` and
 * `/dashboard/apps/*` are the web UI's own pages and stay on the backend.
 * `automations` and `my-computers` are left out: only its cloud chat page links there, and that page is off (D44).
 */
export const DEN_DASHBOARD_PATHS = [
  "/dashboard/ai-gateway",
  "/dashboard/library",
  "/dashboard/members",
  "/dashboard/billing",
  "/dashboard/my-usage",
  "/dashboard/your-connections",
  "/dashboard/mcp-connections",
  "/dashboard/inference",
] as const;

const nameOf = (i: WorkspaceInput) => workspaceName(i.slug);

const labelsOf = (i: WorkspaceInput) => ({
  "app.kubernetes.io/name": "open-cowork-workspace",
  "app.kubernetes.io/managed-by": "open-cowork",
  "cowork/user": i.slug,
});

const selectorOf = (i: WorkspaceInput) => ({
  "app.kubernetes.io/name": "open-cowork-workspace",
  "cowork/user": i.slug,
});

const metadataOf = (i: WorkspaceInput, name = nameOf(i)) => ({
  name,
  namespace: i.namespace,
  labels: labelsOf(i),
});

/** The env a pod start reads from the Secret `ws-<slug>`, keyed by env name; the model and tools keys are files. */
const SECRET_ENV = ["OPENWORK_TOKEN", "OPENWORK_HOST_TOKEN"] as const;

const CONTAINER_SECURITY = {
  allowPrivilegeEscalation: false,
  readOnlyRootFilesystem: true,
  capabilities: { drop: ["ALL"] },
};

const orgSkillsFetchOf = (
  skills: NonNullable<WorkspaceInput["skills"]>,
  image: string,
) => ({
  name: "org-skills",
  image,
  command: ["sh", "-c", ORG_SKILLS_FETCH],
  env: [
    { name: "HOME", value: "/tmp" },
    // /tmp is shared with the workspace container: git must not read a config planted there.
    { name: "GIT_CONFIG_GLOBAL", value: "/dev/null" },
    { name: "GIT_CONFIG_NOSYSTEM", value: "1" },
    { name: "REPO", value: skills.repo },
    { name: "SHA", value: skills.commit },
  ],
  resources: {
    requests: { cpu: "50m", memory: "128Mi" },
    limits: { memory: "512Mi" },
  },
  securityContext: CONTAINER_SECURITY,
  // No Secret: the fetch never sees the keys.
  volumeMounts: [
    { name: "org-skills", mountPath: ORG_SKILLS_MOUNT },
    { name: "tmp", mountPath: "/tmp" },
  ],
});

function sandboxOf(i: WorkspaceInput): object {
  const name = nameOf(i);
  return {
    apiVersion: "agents.x-k8s.io/v1beta1",
    kind: "Sandbox",
    metadata: metadataOf(i),
    spec: {
      // open-cowork applies its own ClusterIP Service; true would make the controller refuse to adopt it.
      service: false,
      podTemplate: {
        metadata: { labels: labelsOf(i) },
        spec: {
          runtimeClassName: "gvisor",
          nodeSelector: WORKSPACE_NODE,
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          // Adapted from OpenShell crates/openshell-driver-kubernetes/src/driver.rs
          // @ e72f46c (Apache-2.0; see NOTICE): without its sysctls (8787 needs no low port).
          securityContext: {
            runAsUser: 1000,
            runAsGroup: 1000,
            runAsNonRoot: true,
            fsGroup: 1000,
            fsGroupChangePolicy: "OnRootMismatch",
            supplementalGroups: [],
            supplementalGroupsPolicy: "Strict",
            seccompProfile: { type: "RuntimeDefault" },
          },
          ...(i.skills && {
            initContainers: [orgSkillsFetchOf(i.skills, i.image)],
          }),
          containers: [
            {
              name: WORKSPACE_CONTAINER,
              image: i.image,
              ports: [{ name: "http", containerPort: PORT }],
              env: [
                ...SECRET_ENV.map((key) => ({
                  name: key,
                  valueFrom: { secretKeyRef: { name, key } },
                })),
                // A cloned repo's opencode.json could read the key files; no org validator can stop it. The v1 engine needs this; v2 has the policies.
                { name: "OPENCODE_DISABLE_PROJECT_CONFIG", value: "1" },
                { name: "OPENCODE_MODELS_URL", value: i.modelsUrl },
                // Envoy keeps the public host; open-cowork's probes use the Service name.
                {
                  name: "OPENWORK_ALLOWED_HOSTS",
                  value: `${hostFor(i.slug, i.domain)},${name}.${i.namespace}.svc.cluster.local`,
                },
              ],
              readinessProbe: { httpGet: { path: "/health", port: PORT } },
              // No CPU limit: a gVisor sandbox (Sentry + Gofer + workload) must not be throttled.
              // Memory: the v2 image rests at ~800-830Mi pod-level under gVisor (measured).
              resources: {
                requests: { cpu: "100m", memory: "896Mi" },
                limits: { memory: "2Gi" },
              },
              securityContext: CONTAINER_SECURITY,
              volumeMounts: [
                { name: "data", mountPath: "/data" },
                { name: "tmp", mountPath: "/tmp" },
                {
                  name: "opencode",
                  mountPath: OPENCODE_DIR,
                  readOnly: true,
                },
                ...(i.skills
                  ? [
                      {
                        name: "org-skills",
                        mountPath: ORG_SKILLS_MOUNT,
                        readOnly: true,
                      },
                      {
                        name: "org-skills",
                        mountPath: ORG_SKILLS_LIBRARY_MOUNT,
                        subPath: `repo/${i.skills.path}`,
                        readOnly: true,
                      },
                    ]
                  : []),
              ],
            },
          ],
          volumes: [
            {
              name: "data",
              persistentVolumeClaim: { claimName: claimName(i.slug) },
            },
            { name: "tmp", emptyDir: { sizeLimit: "1Gi" } },
            {
              name: "opencode",
              projected: {
                // root:1000 under fsGroup 1000: uid 1000 reads the keys, others do not.
                defaultMode: 0o440,
                sources: [
                  {
                    secret: {
                      name,
                      items: [
                        { key: "opencode.json", path: "opencode.json" },
                        { key: "TOKEN", path: KEY_FILE },
                        { key: "COWORK_MCP_TOKEN", path: MCP_TOKEN_FILE },
                        // A Secret key cannot hold `/`; the path puts the plugin in its own directory.
                        { key: WEBSEARCH_KEY, path: "websearch/server.js" },
                      ],
                    },
                  },
                ],
              },
            },
            ...(i.skills
              ? [{ name: "org-skills", emptyDir: { sizeLimit: "256Mi" } }]
              : []),
          ],
        },
      },
    },
  };
}

function serviceOf(i: WorkspaceInput): object {
  return {
    apiVersion: "v1",
    kind: "Service",
    metadata: metadataOf(i),
    spec: {
      type: "ClusterIP",
      selector: selectorOf(i),
      ports: [{ name: "http", port: PORT, targetPort: PORT }],
    },
  };
}

/** Pocket ID sign-in at the gateway, admitting only the workspace owner (the localai SecurityPolicy pattern). */
function securityPolicyOf(i: WorkspaceInput): object {
  return {
    apiVersion: "gateway.envoyproxy.io/v1alpha1",
    kind: "SecurityPolicy",
    metadata: metadataOf(i),
    spec: {
      targetRefs: [
        {
          group: "gateway.networking.k8s.io",
          kind: "HTTPRoute",
          name: nameOf(i),
        },
      ],
      oidc: {
        // Explicit, so the policy does not depend on Pocket ID's discovery document at reconcile.
        provider: {
          issuer: i.issuer,
          authorizationEndpoint: `${i.issuer}/authorize`,
          tokenEndpoint: `${i.issuer}/api/oidc/token`,
        },
        clientID: i.oidcClientId,
        clientSecret: { name: "ws-oidc" },
        logoutPath: "/_cowork/logout",
        // No offline_access: with it, Pocket ID keeps this login after the member signs out there. Without it, Envoy's
        // hourly refresh fails once their session has ended, and the next page load asks for a sign-in.
        // A login that belongs to no session outlives it (docs/setup.md).
        scopes: ["openid", "profile", "email", "groups"],
        // Each redirected background request leaves an OauthNonce/CodeVerifier cookie pair; past Envoy's
        // 100-header limit the sign-in callback resets. Background requests get 401; navigations and
        // requests without the header still go to sign-in.
        denyRedirect: {
          headers: [
            {
              name: "sec-fetch-mode",
              type: "RegularExpression",
              value: "cors|no-cors|same-origin|websocket",
            },
          ],
        },
        cookieNames: { idToken: "ws-id-token" },
      },
      jwt: {
        providers: [
          {
            name: "pocket-id",
            issuer: i.issuer,
            // Without it, an ID token Pocket ID minted for another app would pass.
            audiences: [i.oidcClientId],
            remoteJWKS: { uri: `${i.issuer}/.well-known/jwks.json` },
            extractFrom: { cookies: ["ws-id-token"] },
          },
        ],
      },
      authorization: {
        defaultAction: "Deny",
        rules: [
          {
            name: "owner",
            action: "Allow",
            principal: {
              jwt: {
                provider: "pocket-id",
                claims: [{ name: "sub", values: [i.userId] }],
              },
            },
          },
        ],
      },
    },
  };
}

// `add`, never `set`: a policy the page sends stays, and the browser enforces both.
const connectFenceFilter = ({
  analyticsOrigin,
}: NonNullable<WorkspaceInput["connectFence"]>) => ({
  type: "ResponseHeaderModifier",
  responseHeaderModifier: {
    add: [
      {
        name: "content-security-policy",
        value: ["connect-src 'self' blob: data:", analyticsOrigin]
          .filter(Boolean)
          .join(" "),
      },
    ],
  },
});

/** The user's HTTPRoute: open-cowork's wait page until the Sandbox is Ready, then the Sandbox. */
export function renderRoute(
  input: WorkspaceInput,
  backend: "launcher" | "sandbox",
): object {
  return {
    apiVersion: "gateway.networking.k8s.io/v1",
    kind: "HTTPRoute",
    metadata: metadataOf(input),
    spec: {
      parentRefs: [
        { name: "envoy-internal", namespace: "network", sectionName: "https" },
        { name: "envoy-external", namespace: "network", sectionName: "https" },
      ],
      hostnames: [hostFor(input.slug, input.domain)],
      // routeBackend reads rules[0]; the more specific matches below win regardless of order.
      rules: [
        {
          backendRefs:
            backend === "launcher"
              ? [LAUNCHER]
              : [{ name: nameOf(input), port: PORT }],
          ...(backend === "sandbox" && input.connectFence
            ? { filters: [connectFenceFilter(input.connectFence)] }
            : {}),
        },
        ...LAUNCHER_PATHS.map((path) => ({
          matches: [{ path }],
          backendRefs: [LAUNCHER],
        })),
        // One rule: Gateway API allows 16 rules per route, 64 matches per rule.
        {
          matches: DEN_DASHBOARD_PATHS.map((value) => ({
            path: { type: "PathPrefix", value },
          })),
          backendRefs: [LAUNCHER],
        },
      ],
    },
  };
}

/** Which backend a route read back from the cluster points at. */
export function routeBackend(route: object): "launcher" | "sandbox" {
  const r = route as {
    spec?: { rules?: { backendRefs?: { name?: string }[] }[] };
  };
  return r.spec?.rules?.[0]?.backendRefs?.[0]?.name === LAUNCHER.name
    ? "launcher"
    : "sandbox";
}

/**
 * The Sandbox's first write, a plain create as `open-cowork-mode`: only the fields the CRD
 * requires, so that manager owns them for good and the later apply never removes
 * `operatingMode` by omission (the CRD default would flip the Sandbox to Running).
 */
export function renderSandboxSeed(i: WorkspaceInput): object {
  return {
    apiVersion: "agents.x-k8s.io/v1beta1",
    kind: "Sandbox",
    metadata: { name: nameOf(i), namespace: i.namespace },
    spec: {
      operatingMode: "Suspended",
      podTemplate: {
        spec: { containers: [{ name: WORKSPACE_CONTAINER, image: i.image }] },
      },
    },
  };
}

/** The objects applied for a workspace; the route starts on the launcher. */
export function renderWorkspace(input: WorkspaceInput): WorkspaceObjects {
  return {
    sandbox: sandboxOf(input),
    service: serviceOf(input),
    securityPolicy: securityPolicyOf(input),
    route: renderRoute(input, "launcher"),
  };
}

/** The Secret `ws-<slug>`: `opencode.json`, the two key files, the web search plugin and the two env vars the pod reads. */
export function workspaceSecret(
  input: WorkspaceInput,
  data: WorkspaceSecretData,
): object {
  const values: Record<string, string> = {
    "opencode.json": data.opencodeJson,
    TOKEN: data.modelKey,
    COWORK_MCP_TOKEN: data.mcpToken,
    OPENWORK_TOKEN: data.openworkToken,
    OPENWORK_HOST_TOKEN: data.hostToken,
    [WEBSEARCH_KEY]: WEBSEARCH_PLUGIN_JS,
  };
  return {
    apiVersion: "v1",
    kind: "Secret",
    metadata: metadataOf(input),
    type: "Opaque",
    data: Object.fromEntries(
      Object.entries(values).map(([k, v]) => [
        k,
        Buffer.from(v).toString("base64"),
      ]),
    ),
  };
}

/** The PVC `data-ws-<slug>`: open-cowork's own, with no owner reference, so only purge deletes it. */
export function renderClaim(input: WorkspaceInput): object {
  return {
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata: metadataOf(input, claimName(input.slug)),
    spec: {
      storageClassName: WORKSPACE_STORAGE_CLASS,
      accessModes: ["ReadWriteOnce"],
      resources: { requests: { storage: input.storage } },
    },
  };
}
