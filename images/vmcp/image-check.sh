#!/usr/bin/env bash
# Checks an open-cowork-vmcp image: non-root user, amd64, upstream's entrypoint path, the version
# it reports on a read-only root, and the licence files. With [version], the version must match exactly.
# Usage: images/vmcp/image-check.sh <image> [version]
set -euo pipefail

image="${1:?usage: images/vmcp/image-check.sh <image> [version]}"
want="${2:-}"
work="$(mktemp -d)"
container=""

cleanup() {
  [ -z "$container" ] || docker rm -f "$container" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

docker image inspect "$image" >/dev/null 2>&1 || fail "image $image not found"

user="$(docker image inspect -f '{{.Config.User}}' "$image")"
[ "$user" = "1000:1000" ] || fail "user is '$user', want 1000:1000"
echo "ok: user 1000:1000"

arch="$(docker image inspect -f '{{.Architecture}}' "$image")"
[ "$arch" = "amd64" ] || fail "architecture is '$arch', want amd64"
echo "ok: architecture amd64"

entrypoint="$(docker image inspect -f '{{.Config.Entrypoint}}' "$image")"
[ "$entrypoint" = "[/ko-app/vmcp]" ] || fail "entrypoint is '$entrypoint', want [/ko-app/vmcp]"
echo "ok: entrypoint /ko-app/vmcp"

output="$(docker run --rm --platform linux/amd64 --read-only "$image" version 2>&1)" ||
  fail "'version' failed: $output"
version="$(sed -n 's/.*vmcp version: \([^" ]*\).*/\1/p' <<<"$output")"
case "$version" in
  v*-ocw.*) ;;
  *) fail "version is '$version', want v<toolhive>-ocw.<n>: $output" ;;
esac
[ -z "$want" ] || [ "$version" = "$want" ] || fail "version is '$version', want $want"
echo "ok: vmcp version: $version on a read-only root"

# The static base has no shell, so the files are copied out.
container="$(docker create --platform linux/amd64 "$image")"
docker cp "$container:/usr/share/licenses/open-cowork-vmcp" "$work/licenses" >/dev/null 2>&1 ||
  fail "/usr/share/licenses/open-cowork-vmcp is missing"
grep -q "Apache License" "$work/licenses/LICENSE" || fail "LICENSE is not the Apache License"
grep -q "open-cowork" "$work/licenses/THIRD_PARTY_NOTICES" || fail "THIRD_PARTY_NOTICES does not name open-cowork"
for file in \
  github.com/cedar-policy/cedar-go/LICENSE \
  github.com/segmentio/asm/LICENSE \
  github.com/sergi/go-diff/APACHE-LICENSE-2.0 \
  go.opentelemetry.io/otel/exporters/jaeger/internal/third_party/thrift/LICENSE \
  go.opentelemetry.io/otel/exporters/jaeger/internal/third_party/thrift/NOTICE \
  go.yaml.in/yaml/v2/LICENSE.libyaml; do
  [ -s "$work/licenses/modules/$file" ] || fail "modules/$file is missing"
done
echo "ok: licence and module notices"

echo "PASS: $image"
