#!/bin/sh
# CPA management calls for the cpa-key-billing runbook (P5 Tasks 2 and 3).
# Every call runs inside the manager pod, so the management key stays in that
# pod's env ($CPA_MANAGEMENT_KEY) and never reaches this terminal. The proxy
# itself holds only a bcrypt hash of it.
#
#   mgmt.sh <METHOD> <path> [json] [if-match]   one call; prints the response headers and body
#   mgmt.sh sync-keys                           CPA's client keys into the plugin; prints only the counts
#   mgmt.sh price-gaps                          offered models the plugin cannot price
#
# Only the runbook's paths are allowed (allowed_path); the rest can print secrets.
# Needs the manager image's GNU wget (busybox wget has no --method) and kubectl
# pointed at the cluster.
set -eu

NS=${CPA_NAMESPACE:-llms}
POD=${CPA_MANAGER:-deploy/cpa-manager}
PROXY=${CPA_PROXY_URL:-http://cliproxyapi:8317}

in_pod() {
  script=$1
  shift
  kubectl exec -n "$NS" "$POD" -- env PROXY="$PROXY" sh -c "$script" sh "$@"
}

usage() {
  sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
}

# The runbook's paths, for every method. Anything else (client or provider keys,
# OAuth files, the config, logs) can print a secret, so it is refused.
allowed_path() {
  case ${1%%\?*} in
    *..* | *%*) return 1 ;;
    /healthz | /v0/management/plugin-store | /v0/management/plugin-store/cpa-key-billing/install) return 0 ;;
    /v0/management/plugins | /v0/management/plugins/claude-seat-pacer/status) return 0 ;;
    /v8/management/config/plugins/configs | /v8/management/config/plugins/configs/cpa-key-billing) return 0 ;;
    # keys/sync echoes the plugin's answer; the sync-keys subcommand prints only its counts.
    /v0/management/plugins/cpa-key-billing/keys/sync) return 1 ;;
    /v0/management/plugins/cpa-key-billing/keys | /v0/management/plugins/cpa-key-billing/keys/*) return 0 ;;
    /v0/management/plugins/cpa-key-billing/plans | /v0/management/plugins/cpa-key-billing/routes) return 0 ;;
    /v0/management/plugins/cpa-key-billing/prices | /v0/management/plugins/cpa-key-billing/prices/*) return 0 ;;
  esac
  return 1
}

# Shared by the subcommands: one wget with the management key, failing on 4xx/5xx.
# shellcheck disable=SC2016 # expanded inside the pod
WGET='mg() { wget -q --content-on-error --header "Authorization: Bearer $CPA_MANAGEMENT_KEY" "$@"; }'

case ${1:-} in
  sync-keys)
    # shellcheck disable=SC2016 # expanded inside the pod
    in_pod "$WGET"'
      set -eu
      keys=$(mg -O- "$PROXY/v8/management/config/access/api-keys")
      case $keys in "["*"]") ;; *) echo "error: unexpected access.api-keys response" >&2; exit 1 ;; esac
      resp=$(mg -O- --method=POST --header "Content-Type: application/json" \
        --body-data="{\"keys\":$keys,\"allow_empty\":false}" \
        "$PROXY/v0/management/plugins/cpa-key-billing/keys/sync") || {
        printf "%s" "$resp" | sed -n "s/.*\"error\":\"\\([^\"]*\\)\".*/sync failed: \\1/p" >&2
        exit 1
      }
      for f in added removed; do
        n=$(printf "%s" "$resp" | sed -n "s/.*\"$f\":\\([0-9][0-9]*\\).*/\\1/p")
        if [ -z "$n" ]; then
          # A list of keys: count it, never print it.
          list=$(printf "%s" "$resp" | sed -n "s/.*\"$f\":\\[\\([^]]*\\)\\].*/\\1/p")
          n=$(printf "%s" "$list" | tr "," "\n" | grep -c . || true)
        fi
        echo "$f=$n"
      done'
    ;;
  price-gaps)
    # shellcheck disable=SC2016 # expanded inside the pod
    in_pod "$WGET"'
      set -eu
      # The main client key, held in a variable only (rule: never printed).
      key=$(mg -O- "$PROXY/v0/management/api-keys" | sed -n "s/.*\"api-keys\":\\[\"\\([^\"]*\\)\".*/\\1/p")
      [ -n "$key" ] || { echo "error: no client key found" >&2; exit 1; }
      models=$(wget -q -O- --header "Authorization: Bearer $key" "$PROXY/v1/models" |
        grep -o "\"id\":\"[^\"]*\"" | sed "s/\"id\":\"//; s/\"\$//" || true)
      unset key
      # An empty catalog would otherwise look like no gaps.
      [ -n "$models" ] || { echo "error: /v1/models listed no models (request failed, or every upstream login is down)" >&2; exit 1; }
      rows=""
      set -- $models
      while [ $# -gt 0 ]; do
        q="include_custom=false"
        i=0
        while [ $# -gt 0 ] && [ $i -lt 50 ]; do
          enc=$(printf "%s" "$1" | sed "s/%/%25/g; s/\\//%2F/g; s/+/%2B/g; s/ /%20/g; s/&/%26/g")
          q="$q&model=$enc"
          shift
          i=$((i + 1))
        done
        rows="$rows
$(mg -O- "$PROXY/v0/management/plugins/cpa-key-billing/prices?$q" | sed "s/},{/}\n{/g")"
      done
      gaps=0
      for m in $models; do
        row=$(printf "%s\n" "$rows" | grep -F "\"model_id\":\"$m\"" | head -n 1 || true)
        src=$(printf "%s" "$row" | sed -n "s/.*\"source\":\"\\([^\"]*\\)\".*/\\1/p")
        inp=$(printf "%s" "$row" | sed -n "s/.*\"input_per_1m\":\\(-\\{0,1\\}[0-9.eE+-]*\\).*/\\1/p")
        # Zero once every 0 and . is gone; negative if it starts with -.
        rest=$(printf "%s" "$inp" | tr -d "0.")
        if [ -z "$row" ] || [ "$src" = none ] || [ -z "$rest" ] || [ "${inp#-}" != "$inp" ]; then
          echo "$m"
          gaps=$((gaps + 1))
        fi
      done
      echo "$gaps of $(echo $models | wc -w | tr -d " ") offered models unpriced" >&2'
    ;;
  "" | -h | --help) usage ;;
  *)
    [ $# -ge 2 ] || usage
    method=$(printf '%s' "$1" | tr '[:lower:]' '[:upper:]')
    path=$2
    if ! allowed_path "$path"; then
      echo "refused: $path is not one of the runbook's paths (see allowed_path)" >&2
      exit 1
    fi
    # shellcheck disable=SC2016 # expanded inside the pod
    in_pod '
      set -eu
      m=$1; p=$2; body=${3-}; etag=${4-}
      set -- --method="$m" -S -q --content-on-error -O- \
        --header "Authorization: Bearer $CPA_MANAGEMENT_KEY"
      if [ -n "$body" ]; then set -- "$@" --header "Content-Type: application/json" --body-data="$body"; fi
      if [ -n "$etag" ]; then set -- "$@" --header "If-Match: $etag"; fi
      wget "$@" "$PROXY$p"
      echo' "$method" "$path" "${3-}" "${4-}"
    ;;
esac
