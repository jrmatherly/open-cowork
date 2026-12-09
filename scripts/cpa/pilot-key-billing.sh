#!/bin/sh
# The cpa-key-billing live pilot (P5 Task 3). Jason runs it, one step at a time,
# and records the output in the local results file.
#
#   pilot-key-billing.sh setup                  pilot key, sync, a daily plan of PILOT_CAP_USD, concurrency 3
#   pilot-key-billing.sh overshoot              6 concurrent Haiku requests, twice, then one more
#   pilot-key-billing.sh unpriced <model>       remove a custom price, expect 503, restore it
#   pilot-key-billing.sh pacer                  pacer status around 20 new conversations
#   pilot-key-billing.sh service-keys [model]   one request per service key, inside the pod
#   pilot-key-billing.sh route [--long]         the public route checks (Step 6)
#   pilot-key-billing.sh cleanup                unbind and remove the pilot key, then sync
#
# Env: COWORK_HOST (the public host, e.g. cowork.example.com) for overshoot,
# pacer and route; GATEWAY_IP to pin that host to the gateway from the LAN
# (the internal gateway while the model route is internal-only).
# PILOT_STATE (default ~/.cache/ocw-pilot) keeps the throwaway pilot key and
# plan id, mode 600. PILOT_CAP_USD (default 0.004) is the plan's daily cap;
# a re-run needs plan "pilot" deleted in the plugin's page and PILOT_STATE
# removed. Service keys are read inside the manager pod and never printed;
# only the pilot key (capped at PILOT_CAP_USD a day) and the route check's
# throwaway carrier key (removed when the check ends) leave it.
set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
MGMT="$HERE/mgmt.sh"
NS=${CPA_NAMESPACE:-llms}
POD=${CPA_MANAGER:-deploy/cpa-manager}
PROXY=${CPA_PROXY_URL:-http://cliproxyapi:8317}
STATE=${PILOT_STATE:-$HOME/.cache/ocw-pilot}
KB=/v0/management/plugins/cpa-key-billing
MODEL=claude-haiku-5-5
# Below what overshoot spends: six ~2k-token Haiku 5.5 answers cost about USD 0.006.
CAP=${PILOT_CAP_USD:-0.004}

in_pod() {
  script=$1
  shift
  kubectl exec -n "$NS" "$POD" -- env PROXY="$PROXY" sh -c "$script" sh "$@"
}

need_host() {
  [ -n "${COWORK_HOST:-}" ] || {
    echo "set COWORK_HOST" >&2
    exit 2
  }
}

pilot_key() { cat "$STATE/key"; }

scope_of() {
  if command -v sha256sum >/dev/null; then
    printf 'cli-proxy-api:caller-scope:v1\000%s' "$1" | sha256sum | cut -d' ' -f1
  else
    printf 'cli-proxy-api:caller-scope:v1\000%s' "$1" | shasum -a 256 | cut -d' ' -f1
  fi
}

# curl to the public host, pinned to the gateway when GATEWAY_IP is set. Never
# through a proxy: a proxy ignores --resolve and would see the pilot key.
pub() {
  if [ -n "${GATEWAY_IP:-}" ]; then
    curl --noproxy '*' --resolve "$COWORK_HOST:443:$GATEWAY_IP" "$@"
  else
    curl --noproxy '*' "$@"
  fi
}

chat() {
  # chat <bearer|-> <max_tokens> <text> [stream]: prints the HTTP status; the body goes to $CHAT_BODY.
  bearer=$1 max=$2 text=$3 stream=${4:-false}
  set -- -sS -o "${CHAT_BODY:-/dev/null}" -w '%{http_code}' --max-time 300 -H 'Content-Type: application/json' \
    --data "{\"model\":\"$MODEL\",\"max_tokens\":$max,\"stream\":$stream,\"messages\":[{\"role\":\"user\",\"content\":\"$text\"}]}"
  [ "$bearer" = - ] || set -- "$@" -H "Authorization: Bearer $bearer"
  pub "$@" "https://$COWORK_HOST/llm/v1/chat/completions"
}

# Add or remove one client key in CPA's list, read-modify-write under If-Match.
edit_cpa_key() {
  # shellcheck disable=SC2016 # expanded inside the pod
  in_pod '
    set -eu
    op=$1 k=$2
    url="$PROXY/v8/management/config/access/api-keys"
    for attempt in 1 2 3; do
      hdrs=$(wget -q -S -O /dev/null --header "Authorization: Bearer $CPA_MANAGEMENT_KEY" "$url" 2>&1)
      etag=$(printf "%s\n" "$hdrs" | sed -n "s/^ *[Ee][Tt][Aa][Gg]: *//p" | tr -d "\r" | tail -n 1)
      list=$(wget -q -O- --header "Authorization: Bearer $CPA_MANAGEMENT_KEY" "$url")
      inner=$(printf "%s" "$list" | sed "s/^\[//; s/\]\$//")
      quoted="\"$k\""
      kept=$(printf "%s" "$inner" | tr "," "\n" | grep -vxF "$quoted" | tr "\n" "," | sed "s/,\$//" || true)
      if [ "$op" = add ]; then
        case ",$inner," in *",$quoted,"*) echo "already present"; exit 0 ;; esac
        next="[${kept:+$kept,}$quoted]"
      else
        next="[$kept]"
      fi
      if wget -q -O /dev/null --method=PUT --header "Authorization: Bearer $CPA_MANAGEMENT_KEY" \
        --header "Content-Type: application/json" --header "If-Match: $etag" --body-data="$next" "$url"; then
        echo "$op: ok"
        exit 0
      fi
      echo "attempt $attempt: changed underneath, retrying" >&2
    done
    exit 1' "$1" "$2"
}

# A refusal's error code, so a concurrency 429 and a cap 429 can be told apart.
refusal() {
  sed -n -e 's/.*"code":"\([^"]*\)".*/\1/p' -e t -e 's/.*"type":"\([^"]*\)".*/\1/p' "$1" | head -n 1
}

case ${1:-} in
  setup)
    mkdir -p "$STATE"
    chmod 700 "$STATE"
    # Reusing a plan would skip the only call that binds the scope, and cleanup unbinds it.
    if [ -e "$STATE/plan" ]; then
      echo "refused: $STATE holds a plan from an earlier run; delete plan pilot in the plugin's page and remove $STATE" >&2
      exit 1
    fi
    if "$MGMT" GET "$KB/plans" 2>/dev/null | grep -q '"name":"pilot"'; then
      echo "refused: a plan named pilot already exists; delete it in the plugin's page first" >&2
      exit 1
    fi
    if [ ! -s "$STATE/key" ]; then
      # ocw_k_pilot + 38 base64url characters: 43 after the prefix, as the route's bearer match wants.
      tail=$(head -c 64 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n' | cut -c1-38)
      (umask 077 && printf 'ocw_k_pilot%s' "$tail" >"$STATE/key")
    fi
    key=$(pilot_key)
    scope=$(scope_of "$key")
    edit_cpa_key add "$key"
    "$MGMT" sync-keys
    if [ -s "$STATE/plan" ]; then
      plan=$(cat "$STATE/plan")
    else
      resp=$("$MGMT" POST "$KB/plans" "{\"name\":\"pilot\",\"currency\":\"USD\",\"shared_quota\":false,\"windows\":[{\"name\":\"daily\",\"period_seconds\":86400,\"amount\":$CAP}],\"scopes\":[\"$scope\"]}" 2>/dev/null) || true
      plan=$(printf '%s' "$resp" | sed -n 's/.*"plan":{"id":"\([^"]*\)".*/\1/p')
      [ -n "$plan" ] || {
        echo "plan create failed: $resp" >&2
        echo "the pilot key is in CPA: run cleanup" >&2
        exit 1
      }
      printf '%s' "$plan" >"$STATE/plan"
    fi
    "$MGMT" POST "$KB/keys/concurrency" "{\"scope\":\"$scope\",\"concurrency_limit\":3}" 2>/dev/null
    echo
    echo "pilot scope=$scope plan=$plan"
    echo "stored daily limit: $("$MGMT" GET "$KB/plans" 2>/dev/null | sed -n 's/.*"id":"'"$plan"'"[^]]*"amount":\([0-9.eE+-]*\).*/\1/p') (asked $CAP)"
    ;;
  overshoot)
    need_host
    key=$(pilot_key)
    for round in 1 2; do
      dir=$(mktemp -d)
      for i in 1 2 3 4 5 6; do
        (CHAT_BODY="$dir/$i.body" chat "$key" 2000 "Round $round request $i: write a detailed 1500-word essay on the history of bridges." >"$dir/$i") &
      done
      wait
      printf 'round %s statuses:' "$round"
      for i in 1 2 3 4 5 6; do
        st=$(cat "$dir/$i")
        case $st in 2*) printf ' %s' "$st" ;; *) printf ' %s(%s)' "$st" "$(refusal "$dir/$i.body")" ;; esac
      done
      echo
      rm -rf "$dir"
    done
    echo "waiting 20 s for usage records to settle"
    sleep 20
    echo "pilot key row:"
    row=$("$MGMT" GET "$KB/keys" 2>/dev/null | sed 's/},{"scope"/}\n{"scope"/g' | grep -F "\"$(scope_of "$key")\"" || echo "(not listed)")
    printf '%s\n' "$row"
    used=$(printf '%s' "$row" | sed -n 's/.*"limit":\([0-9.eE+-]*\),"used":\([0-9.eE+-]*\).*/\2/p')
    limit=$(printf '%s' "$row" | sed -n 's/.*"limit":\([0-9.eE+-]*\),"used":.*/\1/p')
    if [ -z "$used" ] || awk -v u="$used" -v l="$limit" 'BEGIN { exit !(u < l) }'; then
      echo "INCONCLUSIVE: used ${used:-?} < limit ${limit:-?}, so the next request cannot show the cap"
    fi
    body=$(mktemp)
    st=$(CHAT_BODY="$body" chat "$key" 50 'One more.')
    printf 'next request: %s %s (expect 429 once spend >= USD %s)\n' "$st" "$(refusal "$body")" "$CAP"
    rm -f "$body"
    ;;
  unpriced)
    need_host
    model=${2:?model id with a custom price row}
    key=$(pilot_key)
    row=$("$MGMT" GET "$KB/prices?model=$model&include_custom=true" 2>/dev/null)
    echo "saved: $row"
    num() { printf '%s' "$row" | sed -n "s/.*\"$1\":\([0-9.eE+-]*\).*/\1/p"; }
    in=$(num input_per_1m) out=$(num output_per_1m) cr=$(num cache_read_per_1m) cw=$(num cache_write_per_1m)
    [ -n "$in" ] && [ -n "$out" ] || {
      echo "no price row to restore; stopping" >&2
      exit 1
    }
    # A reference price survives the DELETE, and the restore below would leave a custom row behind.
    case $row in
      *'"source":"custom"'*) ;;
      *)
        echo "$model has no custom price row; pick an offered model whose source is custom" >&2
        exit 1
        ;;
    esac
    "$MGMT" DELETE "$KB/prices?model_id=$model" 2>/dev/null
    echo
    body=$(pub -sS --max-time 60 -H 'Content-Type: application/json' -H "Authorization: Bearer $key" \
      --data "{\"model\":\"$model\",\"max_tokens\":20,\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}" \
      -w '\nstatus=%{http_code}' "https://$COWORK_HOST/llm/v1/chat/completions" || true)
    echo "unpriced request (expect 503 model_price_error): $body"
    restore="{\"model_id\":\"$model\",\"currency\":\"USD\",\"input_per_1m\":$in,\"output_per_1m\":$out${cr:+,\"cache_read_per_1m\":$cr}${cw:+,\"cache_write_per_1m\":$cw}}"
    "$MGMT" PUT "$KB/prices" "$restore" 2>/dev/null
    echo
    echo "restored: $("$MGMT" GET "$KB/prices?model=$model&include_custom=true" 2>/dev/null)"
    ;;
  pacer)
    need_host
    key=$(pilot_key)
    echo "pacer before:"
    "$MGMT" GET /v0/management/plugins/claude-seat-pacer/status 2>/dev/null
    echo
    i=1
    while [ "$i" -le 20 ]; do
      printf '%s ' "$(chat "$key" 20 "Conversation $i of run $$-$(date +%s): say ok.")"
      i=$((i + 1))
    done
    echo
    echo "pacer after:"
    "$MGMT" GET /v0/management/plugins/claude-seat-pacer/status 2>/dev/null
    echo
    echo "routes (expect {\"routes\":[]}):"
    "$MGMT" GET "$KB/routes" 2>/dev/null
    echo
    ;;
  service-keys)
    # shellcheck disable=SC2016 # expanded inside the pod
    in_pod '
      set -eu
      model=$1
      keys=$(wget -q -O- --header "Authorization: Bearer $CPA_MANAGEMENT_KEY" "$PROXY/v0/management/api-keys" |
        sed -n "s/.*\"api-keys\":\\[\\([^]]*\\)\\].*/\\1/p" | tr "," "\n" | sed "s/^\"//; s/\"\$//")
      i=0
      printf "%s\n" "$keys" | while IFS= read -r k; do
        case $k in "" | ocw_k_*) continue ;; esac
        i=$((i + 1))
        hdrs=$(wget -q -S -O /dev/null --method=POST --header "Authorization: Bearer $k" \
          --header "Content-Type: application/json" \
          --body-data="{\"model\":\"$model\",\"max_tokens\":10,\"messages\":[{\"role\":\"user\",\"content\":\"say ok\"}]}" \
          "$PROXY/v1/chat/completions" 2>&1 || true)
        echo "service key $i: $(printf "%s\n" "$hdrs" | sed -n "s/^ *HTTP\/[0-9.]* \([0-9]*\).*/\1/p" | tail -n 1) (expect 200)"
      done' "${2:-$MODEL}"
    ;;
  route)
    need_host
    key=$(pilot_key)
    fake="ocw_k_$(head -c 64 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n' | cut -c1-43)"
    st() { pub -sS -o /dev/null -w '%{http_code}' --max-time 60 "$@"; }
    echo "chat non-stream (200): $(chat "$key" 20 'say ok')"
    echo "chat stream (200): $(chat "$key" 20 'say ok' true)"
    echo "chat without a key (404; 403 bad_origin for a POST without Origin): $(chat - 20 'say ok')"
    echo "models (200): $(st -H "Authorization: Bearer $key" "https://$COWORK_HOST/llm/v1/models")"
    echo "unknown ocw_k_ (401): $(chat "$fake" 20 'say ok')"
    for p in /llm/v0/management/config /llm/v1/tunnel /anthropic/callback; do
      echo "$p (404): $(st -H "Authorization: Bearer $key" "https://$COWORK_HOST$p")"
    done
    # A throwaway CPA client key stands in for a service key, so no real key ever
    # goes into a public URL or header (Cloudflare and Envoy log query strings).
    carrier="pilot-carrier-$(head -c 64 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n' | cut -c1-40)"
    # Armed first (removing an absent key is harmless) and fully quiet, so a
    # closed log pipe on Ctrl-C cannot kill the removal.
    trap 'edit_cpa_key remove "$carrier" >/dev/null 2>&1; "$MGMT" sync-keys >/dev/null 2>&1' EXIT
    trap 'exit 130' INT TERM HUP
    edit_cpa_key add "$carrier"
    "$MGMT" sync-keys >/dev/null
    echo "service-key carriers with a throwaway client key (expect no 2xx):"
    body='{"model":"claude-haiku-5-5","max_tokens":5,"messages":[{"role":"user","content":"hi"}]}'
    for path in /llm/v1/chat/completions /llm/v1/models; do
      u="https://$COWORK_HOST$path"
      if [ "$path" = /llm/v1/models ]; then
        set --
      else
        set -- -X POST -H 'Content-Type: application/json' --data "$body"
      fi
      for check in "bearer=carrier (404/403)" "x-goog-api-key (401)" "x-api-key (401)" "?key= (404)" "?auth_token= (404)" "?%6Bey= (not 2xx)" "?k%65y= (not 2xx)" "?%61uth_token= (not 2xx)"; do
        case $check in
          bearer*) got=$(st "$@" -H "Authorization: Bearer $carrier" "$u") ;;
          x-goog*) got=$(st "$@" -H "Authorization: Bearer $fake" -H "X-Goog-Api-Key: $carrier" "$u") ;;
          x-api*) got=$(st "$@" -H "Authorization: Bearer $fake" -H "X-Api-Key: $carrier" "$u") ;;
          "?key="*) got=$(st "$@" -H "Authorization: Bearer $fake" "$u?key=$carrier") ;;
          "?auth_token="*) got=$(st "$@" -H "Authorization: Bearer $fake" "$u?auth_token=$carrier") ;;
          "?%6Bey="*) got=$(st "$@" -H "Authorization: Bearer $fake" "$u?%6Bey=$carrier") ;;
          "?k%65y="*) got=$(st "$@" -H "Authorization: Bearer $fake" "$u?k%65y=$carrier") ;;
          *) got=$(st "$@" -H "Authorization: Bearer $fake" "$u?%61uth_token=$carrier") ;;
        esac
        case $got in 2*) echo "FAIL $path $check: $got" ;; *) echo "ok   $path $check: $got" ;; esac
      done
    done
    if [ "${2:-}" = --long ]; then
      echo "long non-stream past 125 s (200; Cloudflare 524 otherwise):"
      chat "$key" 16000 'Think step by step at great length, then write a 6000-word story about a lighthouse keeper.'
      echo
    fi
    ;;
  cleanup)
    key=$(pilot_key)
    scope=$(scope_of "$key")
    "$MGMT" POST "$KB/keys/unbind" "{\"scope\":\"$scope\"}" 2>/dev/null || true
    echo
    edit_cpa_key remove "$key"
    "$MGMT" sync-keys
    echo "No plan delete route is confirmed in v1.5.4: delete plan $(cat "$STATE/plan" 2>/dev/null || echo '?') in the plugin's page, then remove $STATE."
    ;;
  *)
    sed -n '2,21p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
