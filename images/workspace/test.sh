#!/usr/bin/env bash
# Smoke test for the workspace image: build, run read-only as uid 1000, check the contract.
set -euo pipefail
cd "$(dirname "$0")"
# CI passes IMAGE, already built by the workflow; locally the script builds it.
if [ -z "${IMAGE:-}" ]; then
  image=open-cowork-workspace:test
  docker build --platform linux/amd64 -t "$image" .
else
  image=$IMAGE
fi

tmp=$(mktemp -d)
# the image runs as uid 1000 and mktemp -d makes 0700 owned by the runner (uid 1001 on GitHub-hosted Ubuntu), so /data would not be writable; Docker Desktop hides this
chmod 0777 "$tmp"
cleanup() { docker rm -f ws >/dev/null 2>&1 || true; }
# uid 1000's files may not be removable by the runner; the runner is thrown away anyway.
trap 'cleanup; rm -rf "$tmp" 2>/dev/null || true' EXIT

run() {
  cleanup
  docker run -d --name ws --platform linux/amd64 --read-only --tmpfs /tmp \
    -v "$tmp:/data" -p 8787:8787 \
    -e OPENWORK_TOKEN=t -e OPENWORK_HOST_TOKEN=h \
    -e OPENWORK_ALLOWED_HOSTS=localhost,ws-x.workspaces.svc.cluster.local \
    "$image" >/dev/null
}

wait_health() {
  for _ in $(seq 1 120); do
    [ "$(curl -s -o /dev/null -w '%{http_code}' http://localhost:8787/health 2>/dev/null || true)" = 200 ] && return 0
    sleep 1
  done
  docker logs ws | tail -40
  echo "health never reached 200" >&2
  return 1
}

run
wait_health
[ "$(docker exec ws id -u)" = 1000 ]
# opencodeInstalledVersion stays null when OPENWORK_OPENCODE_BIN supplies the engine; opencodeVersion is the one running.
curl -fsS http://localhost:8787/health | jq -e '.opencodeVersion == "1.18.33"'
[ "$(docker exec ws opencode --version)" = 1.18.33 ]
curl -fsS -H 'Authorization: Bearer t' http://localhost:8787/opencode/session/status | jq -e 'type == "object"'
[ "$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: ws-x.workspaces.svc.cluster.local' http://localhost:8787/health)" = 200 ]
[ "$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: ws-y.workspaces.svc.cluster.local' http://localhost:8787/health)" = 403 ]
envs=$(docker exec ws env)
grep -qx 'OPENWORK_ENGINE_AUTO_UPGRADE=0' <<<"$envs"
grep -qx 'OPENWORK_DISABLE_FREE_INFERENCE=1' <<<"$envs"
grep -qx 'OPENWORK_DISABLE_HOSTED_MODELS=1' <<<"$envs"
sleep 60 # idle: the engine must not auto-upgrade to v2
curl -fsS http://localhost:8787/health | jq -e '.opencodeVersion == "1.18.33"'
curl -fsS -H 'Authorization: Bearer t' http://localhost:8787/opencode/session/status | jq -e 'type == "object"'
# openwork-server 0.18.76 keeps its state in $HOME/.config/openwork (measured); set -e ignores a failing `! cmd`, hence the if.
[ -d "$tmp/.config/openwork" ]
if grep -rqs '"chatRouting": *true' "$tmp/.config/openwork"; then
  echo "chatRouting is on: prompts could leave the org" >&2
  exit 1
fi

# Second start on the same volume with no network: plugin deps come from the bundled seed, not npm.
docker rm -f ws >/dev/null
docker run -d --name ws --platform linux/amd64 --read-only --tmpfs /tmp --network none \
  -v "$tmp:/data" \
  -e OPENWORK_TOKEN=t -e OPENWORK_HOST_TOKEN=h -e OPENWORK_ALLOWED_HOSTS=localhost \
  "$image" >/dev/null
for _ in $(seq 1 120); do
  docker exec ws node -e "fetch('http://127.0.0.1:8787/health').then(r=>process.exit(r.status===200?0:1),()=>process.exit(1))" && break
  sleep 1
done
docker exec ws node -e "fetch('http://127.0.0.1:8787/health').then(r=>process.exit(r.status===200?0:1),()=>process.exit(1))"
[ -d "$tmp/.config/opencode/node_modules" ]
echo "workspace image: PASS"
