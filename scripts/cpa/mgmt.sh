#!/bin/sh
# CPA management calls for the cpa-key-billing runbook (P5 Tasks 2 and 3).
# Every call runs inside the open-cowork server pod (pod.mjs), so the management
# key stays in that pod's env ($CPA_MANAGEMENT_KEY) and never reaches this
# terminal. The proxy itself holds only a bcrypt hash of it.
#
#   mgmt.sh <METHOD> <path> [json] [if-match]   one call; prints the response headers and body
#   mgmt.sh sync-keys                           CPA's client keys into the plugin; prints only the counts
#   mgmt.sh price-gaps                          offered models the plugin cannot price
#
# Only the runbook's paths are allowed (allowed_path); the rest can print secrets.
# Needs kubectl pointed at the cluster. Env: CPA_NAMESPACE and CPA_POD (the server
# pod), CPA_PROXY_URL (the proxy as that pod reaches it).
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
NS=${CPA_NAMESPACE:-open-cowork}
POD=${CPA_POD:-deploy/open-cowork}
PROXY=${CPA_PROXY_URL:-http://cliproxyapi.llms.svc.cluster.local:8317}

in_pod() {
  kubectl exec -i -n "$NS" "$POD" -c app -- env PROXY="$PROXY" \
    node --max-old-space-size=64 --input-type=module - "$@" <"$HERE/pod.mjs"
}

usage() {
  sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
}

# The runbook's paths, for every method. Anything else (client or provider keys,
# OAuth files, the config, logs) can print a secret, so it is refused. CPA retires
# its own /v0/management routes on 2027-01-01; a plugin's routes stay there.
allowed_path() {
  case ${1%%\?*} in
    *..* | *%*) return 1 ;;
    /healthz | /v8/management/plugins/store | /v8/management/plugins/store/cpa-key-billing/install) return 0 ;;
    /v8/management/plugins | /v0/management/plugins/claude-seat-pacer/status) return 0 ;;
    /v8/management/config/plugins/configs | /v8/management/config/plugins/configs/cpa-key-billing) return 0 ;;
    # keys/sync echoes the plugin's answer; the sync-keys subcommand prints only its counts.
    /v0/management/plugins/cpa-key-billing/keys/sync) return 1 ;;
    /v0/management/plugins/cpa-key-billing/keys | /v0/management/plugins/cpa-key-billing/keys/*) return 0 ;;
    /v0/management/plugins/cpa-key-billing/plans | /v0/management/plugins/cpa-key-billing/routes) return 0 ;;
    /v0/management/plugins/cpa-key-billing/prices | /v0/management/plugins/cpa-key-billing/prices/*) return 0 ;;
  esac
  return 1
}

case ${1:-} in
  sync-keys | price-gaps) in_pod "$1" ;;
  # For pilot-key-billing.sh.
  edit-key | service-keys) in_pod "$@" ;;
  "" | -h | --help) usage ;;
  *)
    [ $# -ge 2 ] || usage
    method=$(printf '%s' "$1" | tr '[:lower:]' '[:upper:]')
    path=$2
    if ! allowed_path "$path"; then
      echo "refused: $path is not one of the runbook's paths (see allowed_path)" >&2
      exit 1
    fi
    in_pod call "$method" "$path" "${3-}" "${4-}"
    ;;
esac
