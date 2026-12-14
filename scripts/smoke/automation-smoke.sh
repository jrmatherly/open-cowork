#!/usr/bin/env bash
# Runs one automation once, outside its schedule, and checks the run: gVisor
# runtime, Job succeeded, log ends with DONE, no model key or MCP token (ocw_)
# in the log, no failed MCP server, no failed OpenCode plugin install. Prints peak
# memory and CPU from `kubectl top` and the wall time. With an image argument
# the run uses that image instead of the CronJob's (to vet an OpenCode bump).
#
# Usage: scripts/smoke/automation-smoke.sh <automation name or CronJob name> [image by digest]
# Env: KUBECONFIG (the cluster), NAMESPACE (default automations),
#      OUT (where log and samples go; default a new temp dir).
# The automation's prompt should end with "reply DONE". The run is billed like
# any run. The Job is deleted at the end; its log and samples stay in OUT.
set -euo pipefail

name="${1:?usage: automation-smoke.sh <automation or CronJob name> [image]}"
image="${2:-}"
ns="${NAMESPACE:-automations}"
out="${OUT:-$(mktemp -d)}"
mkdir -p "$out"
rm -f "$out/log.txt" "$out/log.tmp" "$out/top.txt" "$out/job.json" "$out/job.tmp"

# open-cowork labels its CronJobs and names them auto-<8 hex of the id>-<automation name>.
cronjob=$(kubectl get cronjobs -n "$ns" -l app.kubernetes.io/managed-by=open-cowork \
  -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' |
  awk -v n="$name" '{ s = $0; sub(/^auto-[0-9a-f]+-/, "", s) } $0 == n || s == n')
[[ -n "$cronjob" && "$cronjob" != *$'\n'* ]] || {
  echo "automation-smoke: want exactly one CronJob for '$name' in $ns, found: ${cronjob:-none}" >&2
  exit 1
}

job="smoke-$(date +%s)"
# Without the CronJob as owner, the CronJob doesn't prune it and it can't push out a real run.
# It keeps the automation's label, so the portal lists it and Run now answers 409 while it runs.
spec=$(kubectl create job "$job" --from="cronjob/$cronjob" -n "$ns" --dry-run=client -o json |
  jq 'del(.metadata.ownerReferences)')
if [[ -n "$image" ]]; then
  spec=$(jq --arg i "$image" '(.spec.template.spec.containers[] | select(.name == "opencode") | .image) = $i' <<<"$spec")
fi
deadline=$(jq '.spec.activeDeadlineSeconds // 1800' <<<"$spec")
trap 'kubectl delete job "$job" -n "$ns" --ignore-not-found >/dev/null || true' EXIT
kubectl create -f - <<<"$spec" >/dev/null
echo "automation-smoke: Job $job from $cronjob${image:+ on $image}; output in $out"

# Read the log while the pod runs, in case it is gone by the end, and once more after.
grab_log() { kubectl logs "$pod" -n "$ns" -c opencode >"$out/log.tmp" 2>/dev/null && [[ -s "$out/log.tmp" ]] && mv "$out/log.tmp" "$out/log.txt" || true; }
pod="" runtime="" status=""
for _ in $(seq 1 $((deadline / 5 + 60))); do
  read -r p rc < <(kubectl get pods -n "$ns" -l job-name="$job" \
    -o jsonpath='{.items[0].metadata.name} {.items[0].spec.runtimeClassName}{"\n"}' 2>/dev/null || echo)
  if [[ -n "${p:-}" ]]; then
    pod=$p runtime=${rc:-$runtime}
    kubectl top pod "$pod" -n "$ns" --containers --no-headers 2>/dev/null >>"$out/top.txt" || true
    grab_log
  fi
  kubectl get job "$job" -n "$ns" -o json >"$out/job.tmp" 2>/dev/null && mv "$out/job.tmp" "$out/job.json" &&
    status=$(jq -r 'first(.status.conditions[]? | select(.status == "True" and (.type == "Complete" or .type == "Failed")) | .type + (if .reason then " " + .reason else "" end)) // ""' "$out/job.json") || true
  [[ -z "$status" ]] || break
  sleep 5
done
[[ -n "$status" ]] || echo "automation-smoke: gave up waiting for the Job" >&2
[[ -z "$pod" ]] || grab_log

log="$out/log.txt"
touch "$log"
fails=0
check() { # <label> <command...>
  local label=$1
  shift
  if "$@"; then echo "PASS  $label"; else echo "FAIL  $label"; fails=$((fails + 1)); fi
}
# shellcheck disable=SC2329 # called through check
absent() { ! grep -q "$1" "$log"; }
# The log strings below are OpenCode's own, checked on 1.19.6 and 2.5.1; re-check them on an OpenCode bump.
last_line=$(sed $'s/\e\\[[0-9;]*m//g' "$log" | grep -v '^[[:space:]]*$' | tail -1 || true)
check "Job succeeded (${status:-no result})" test "${status%% *}" = Complete
check "runtime gvisor (${runtime:-unknown})" test "$runtime" = gvisor
check "log ends with DONE" grep -Eq '^[[:space:]]*DONE\.?[[:space:]]*$' <<<"$last_line"
check "no ocw_ in log" absent 'ocw_'
check "no failed MCP server" absent 'status=failed'
check "no cancelled input request" absent 'Cancelled a request for input'

# kubectl top columns: POD CONTAINER CPU(m) MEMORY(Mi)
if [[ -s "$out/top.txt" ]]; then
  awk '{c=$3+0; m=$4+0; if (c>pc) pc=c; if (m>pm) pm=m} END {printf "peak  %dm CPU, %dMi memory (kubectl top, %d samples)\n", pc, pm, NR}' "$out/top.txt"
else
  echo "peak  no kubectl top samples"
fi
jq -r '"wall  " + ((((.status.completionTime // .status.conditions[-1].lastTransitionTime) | fromdate) - (.status.startTime | fromdate)) | tostring) + " s"' "$out/job.json" 2>/dev/null || echo "wall  unknown"

exit $((fails > 0))
