#!/usr/bin/env bash
# Adds the token-exchange spike to the smoke cluster (P4 Task 15). Run from the repo root after ../setup.sh.
set -euo pipefail

here=apps/server/test/toolhive-smoke
# ../setup.sh creates the namespace before the namespace-scoped operator.
kubectl get ns xchg >/dev/null 2>&1 || kubectl create ns xchg
kubectl create configmap smoke-helper -n xchg \
  --from-file=apps/server/dist/mcp/helper-rpc.js --from-file="$here/helper-entry.mjs"
kubectl create configmap xchg-stubs -n xchg --from-file="$here/stub-introspect.mjs" \
  --from-file="$here/exchange/stub-sts.mjs" --from-file="$here/exchange/echo-mcp.mjs"
kubectl apply -f "$here/exchange/manifests.yaml"
until kubectl get deploy tools -n xchg >/dev/null 2>&1; do sleep 2; done
kubectl wait --for=condition=Available deploy --all -n xchg --timeout=600s
