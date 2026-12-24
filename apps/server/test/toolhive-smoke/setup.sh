#!/usr/bin/env bash
# Builds the kind cluster for the ToolHive smoke test (P4 Task 14). Run from the repo root.
# Usage: [VMCP_IMAGE=<local image>] apps/server/test/toolhive-smoke/setup.sh [toolhive_version]
# VMCP_IMAGE replaces the chart's vMCP; build it from images/vmcp first.
set -euo pipefail

version=${1:-0.80.0}
here=apps/server/test/toolhive-smoke

# kind copies the host's proxy settings into the node; a proxy on the host's loopback is unreachable there.
# exchange/ runs the built server from this checkout, so the node sees what that needs, and no more.
env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy kind create cluster --name thv-smoke --config - <<EOF
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
nodes:
  - role: control-plane
    extraMounts:
      - { hostPath: "$PWD/node_modules", containerPath: /repo/node_modules, readOnly: true }
      - { hostPath: "$PWD/packages", containerPath: /repo/packages, readOnly: true }
      - { hostPath: "$PWD/apps/server", containerPath: /repo/apps/server, readOnly: true }
EOF
if [ -n "${VMCP_IMAGE:-}" ]; then kind load docker-image "$VMCP_IMAGE" --name thv-smoke; fi
# The operator's namespaced RBAC lands in these at install time, so they exist first.
kubectl create ns smoke
kubectl create ns xchg
helm install crds oci://ghcr.io/stacklok/toolhive/toolhive-operator-crds --version "$version"
# Namespace-scoped, as home-cluster deploys it: the smoke test guards that shape.
helm install op oci://ghcr.io/stacklok/toolhive/toolhive-operator --version "$version" \
  -n toolhive-system --create-namespace \
  --set 'operator.env[0].name=TOOLHIVE_SKIP_UPDATE_CHECK' --set-string 'operator.env[0].value=true' \
  --set operator.rbac.scope=namespace --set 'operator.rbac.allowedNamespaces={smoke,xchg}' \
  --set operator.features.storageVersionMigrator=false \
  ${VMCP_IMAGE:+--set "operator.vmcpImage=$VMCP_IMAGE"}
helm install eg oci://docker.io/envoyproxy/gateway-helm --version v1.10.0 \
  -n envoy-gateway-system --create-namespace --wait --timeout 15m
# Builds the server and the workspace packages it imports, as a clean checkout has neither.
pnpm turbo run build --filter=@open-cowork/server
kubectl create configmap smoke-helper -n smoke \
  --from-file=apps/server/dist/mcp/helper-rpc.js --from-file="$here/helper-entry.mjs"
kubectl create configmap smoke-stubs -n smoke \
  --from-file="$here/stub-introspect.mjs" --from-file="$here/echo.mjs" \
  --from-file="$here/resource-stub.mjs" --from-file="$here/apps-stub.mjs"
kubectl wait --for=condition=Available deploy --all -n toolhive-system --timeout=300s
kubectl apply -f "$here/manifests.yaml"
# The operator creates the vMCP and yardstick Deployments after the CRs exist.
for d in tools yardstick; do
  until kubectl get deploy "$d" -n smoke >/dev/null 2>&1; do sleep 2; done
done
kubectl wait --for=condition=Available deploy --all -n smoke --timeout=600s
if [ -n "${VMCP_IMAGE:-}" ]; then
  running=$(kubectl get deploy tools -n smoke -o jsonpath='{.spec.template.spec.containers[?(@.name=="vmcp")].image}')
  if [ "$running" != "$VMCP_IMAGE" ]; then
    echo "refusing: the vmcp container runs $running, not $VMCP_IMAGE" >&2
    exit 1
  fi
fi
