#!/usr/bin/env bash
# Checks an open-cowork image: non-root user, amd64, port 8080, /healthz 200 on a
# read-only root with only /tmp writable, and no sources or test helpers inside.
# Usage: deploy/image-check.sh <image>
# App settings come from deploy/check.env when it exists (gitignored); otherwise
# throwaway non-secret values are generated here. DATABASE_URL always points at a
# throwaway postgres:18 container on a private docker network.
set -euo pipefail

image="${1:?usage: deploy/image-check.sh <image>}"
here="$(cd "$(dirname "$0")" && pwd)"
run_id="ocw-check-$$"
net="$run_id"
pg="$run_id-pg"
app="$run_id-app"
work="$(mktemp -d)"

cleanup() {
  docker rm -f "$app" "$pg" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

rand() { openssl rand -base64 48 | tr -d '/+=\n' | cut -c1-"$1"; }

docker image inspect "$image" >/dev/null 2>&1 || fail "image $image not found"

user="$(docker image inspect -f '{{.Config.User}}' "$image")"
[ "$user" = "1000:1000" ] || fail "user is '$user', want 1000:1000"
echo "ok: user 1000:1000"

arch="$(docker image inspect -f '{{.Architecture}}' "$image")"
[ "$arch" = "amd64" ] || fail "architecture is '$arch', want amd64"
echo "ok: architecture amd64"

ports="$(docker image inspect -f '{{json .Config.ExposedPorts}}' "$image")"
case "$ports" in
  *'"8080/tcp"'*) echo "ok: exposes 8080/tcp" ;;
  *) fail "ExposedPorts is $ports, want 8080/tcp" ;;
esac

if docker run --rm --platform linux/amd64 --entrypoint sh "$image" -c 'ls /app/apps/server/src' >/dev/null 2>&1; then
  fail "/app/apps/server/src exists; sources must be stripped"
fi
echo "ok: server sources stripped"

# shellcheck disable=SC2016 # expanded inside the container
docker run --rm --platform linux/amd64 --entrypoint sh "$image" -c '
  cd /app/apps/server || exit 1
  core="$(readlink -f node_modules/@open-cowork/core)" || exit 1
  contract="$(readlink -f node_modules/@open-cowork/contract)" || exit 1
  for p in dist/testing "$core/dist/testing" "$core/src" "$contract/src"; do
    if [ -e "$p" ]; then echo "present: $p" >&2; exit 1; fi
  done' || fail "test helpers or package sources left in the image"
echo "ok: dist/testing and package sources absent"

pg_password="$(rand 32)"
env_file="$work/app.env"
if [ -f "$here/check.env" ]; then
  cp "$here/check.env" "$env_file"
else
  kek="$(openssl rand -base64 32)"
  cat >"$env_file" <<EOF
PUBLIC_URL=https://cowork.example.test
ADMIN_URL=https://cowork-admin.example.test
AUTH_SECRETS=1:$(rand 48)
KEY_ENCRYPTION_KEYS=k1:$kek
POCKET_ID_ISSUER=https://id.example.test
POCKET_ID_CLIENT_SECRET=$(rand 32)
POCKET_ID_API_KEY=$(rand 32)
EOF
fi
chmod 600 "$env_file"

docker network create "$net" >/dev/null
docker run -d --rm --name "$pg" --network "$net" \
  -e POSTGRES_USER=cowork -e POSTGRES_DB=cowork -e POSTGRES_PASSWORD="$pg_password" \
  docker.io/library/postgres:18@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328 >/dev/null

pg_ready=""
for _ in $(seq 1 60); do
  if docker exec "$pg" pg_isready -U cowork -d cowork -h 127.0.0.1 >/dev/null 2>&1; then
    pg_ready=1
    break
  fi
  sleep 1
done
[ -n "$pg_ready" ] || fail "postgres did not become ready"

# -e after --env-file wins, so the throwaway database is always used.
docker run -d --rm --name "$app" --network "$net" --platform linux/amd64 \
  --read-only --tmpfs /tmp --user 1000:1000 \
  --env-file "$env_file" \
  -e DATABASE_URL="postgres://cowork:$pg_password@$pg:5432/cowork" \
  -p 127.0.0.1::8080 "$image" >/dev/null

host_port="$(docker port "$app" 8080/tcp | head -n1 | sed 's/.*://')"
status=""
deadline=$((SECONDS + 20))
while [ "$SECONDS" -lt "$deadline" ]; do
  status="$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:$host_port/healthz" 2>/dev/null || true)"
  [ "$status" = "200" ] && break
  sleep 1
done
if [ "$status" != "200" ]; then
  docker logs "$app" >&2 2>&1 || true
  fail "/healthz answered '$status' within 20 s, want 200"
fi
echo "ok: /healthz 200 on a read-only root"

echo "PASS: $image"
