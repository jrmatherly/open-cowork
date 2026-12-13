#!/bin/sh
set -eu
mkdir -p /data/workspace
[ -e /data/workspace/AGENTS.md ] || : >/data/workspace/AGENTS.md
v2-backup.sh
exec openwork-server web --host 0.0.0.0 --port 8787 --workspace /data/workspace \
  --approval auto --allowed-hosts "$OPENWORK_ALLOWED_HOSTS"
