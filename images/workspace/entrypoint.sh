#!/bin/sh
set -eu
mkdir -p /data/workspace /data/.config/opencode
[ -e /data/workspace/AGENTS.md ] || : >/data/workspace/AGENTS.md
v2-backup.sh
# OPENWORK_OPENCODE_BIN skips openwork-server's own seed, so seed the plugin deps here, offline.
# Reseed when the volume was seeded from another image's tgz (the PVC outlives image bumps).
# Extract beside it, then rename: a start killed mid-extract must not leave a half-seeded node_modules.
dir=/data/.config/opencode
tgz=$(ls /usr/local/lib/node_modules/openwork-server/dist/opencode-plugin-deps-*.tgz)
want=$(basename "$tgz")
if [ ! -d "$dir/node_modules" ] || [ "$(cat "$dir/.seed-version" 2>/dev/null || true)" != "$want" ]; then
  seed=$dir/.seed
  rm -rf "$seed" && mkdir "$seed"
  tar -xzf "$tgz" -C "$seed"
  rm -rf "$dir/node_modules.old"
  [ -d "$dir/node_modules" ] && mv "$dir/node_modules" "$dir/node_modules.old"
  mv "$seed"/package.json "$seed"/package-lock.json "$dir"/
  mv "$seed"/node_modules "$dir/node_modules"
  rm -rf "$seed" "$dir/node_modules.old"
  printf '%s\n' "$want" >"$dir/.seed-version"
fi
exec openwork-server web --host 0.0.0.0 --port 8787 --workspace /data/workspace \
  --approval auto --allowed-hosts "$OPENWORK_ALLOWED_HOSTS"
