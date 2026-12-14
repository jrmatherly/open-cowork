import {
  CoreV1Api,
  createConfiguration,
  type KubeConfig,
  KubernetesObjectApi,
  ServerConfiguration,
} from "@kubernetes/client-node";

/** `makeApiClient` takes no configuration, so this sets the context's namespace the way it does. */
class ObjectsApi extends KubernetesObjectApi {
  constructor(
    config: ConstructorParameters<typeof KubernetesObjectApi>[0],
    kc: KubeConfig,
  ) {
    super(config);
    this.setDefaultNamespace(kc);
  }
}

/**
 * The cluster clients, each call aborted after `timeoutMs`; client-node 2.0.2 has no timeout of its own.
 * Never pass a per-call `middleware` option: its default merge strategy replaces this one.
 * shortcut: our own timeout middleware; switch to client-node's `requestTimeoutMiddleware` once a release ships it.
 */
export function kubeApis(kc: KubeConfig, timeoutMs = 30_000) {
  const server = kc.getCurrentCluster()?.server;
  if (server === undefined) throw new Error("No active cluster!");
  // One configuration per client: generated APIs reverse their middleware list in place.
  const config = () =>
    createConfiguration({
      baseServer: new ServerConfiguration(server, {}),
      authMethods: { default: kc },
      promiseMiddleware: [
        {
          pre: async (ctx) => {
            ctx.setHeaderParam("User-Agent", "open-cowork");
            ctx.setSignal(AbortSignal.timeout(timeoutMs));
            return ctx;
          },
          post: async (rsp) => rsp,
        },
      ],
    });
  return {
    objects: new ObjectsApi(config(), kc),
    core: new CoreV1Api(config()),
  };
}
