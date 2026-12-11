#!/bin/sh
set -eu
mkdir -p /data/workspace /data/.config/opencode
# OPENWORK_OPENCODE_BIN skips openwork-server's own seed, so seed the plugin deps here, offline.
# Extract beside it, then rename: a start killed mid-extract must not leave a half-seeded node_modules.
if [ ! -d /data/.config/opencode/node_modules ]; then
  seed=/data/.config/opencode/.seed
  rm -rf "$seed" && mkdir "$seed"
  tar -xzf /usr/local/lib/node_modules/openwork-server/dist/opencode-plugin-deps-*.tgz -C "$seed"
  mv "$seed"/package.json "$seed"/package-lock.json /data/.config/opencode/
  mv "$seed"/node_modules /data/.config/opencode/node_modules
  rmdir "$seed"
fi
exec openwork-server web --host 0.0.0.0 --port 8787 --workspace /data/workspace \
  --approval auto --allowed-hosts "$OPENWORK_ALLOWED_HOSTS"
