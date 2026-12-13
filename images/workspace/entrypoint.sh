#!/bin/sh
set -eu
mkdir -p /data/workspace
# A dangling symlink is left as it is: writing through it would stop the start.
[ -e /data/workspace/AGENTS.md ] || [ -L /data/workspace/AGENTS.md ] || : >/data/workspace/AGENTS.md
v2-backup.sh
exec openwork-server web --host 0.0.0.0 --port 8787 --workspace /data/workspace \
  --approval auto --allowed-hosts "$OPENWORK_ALLOWED_HOSTS"
