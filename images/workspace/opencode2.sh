#!/bin/sh
# openwork-server passes v2 only an env allowlist, and points it at a config dir on the member's volume.
# The engine reads openwork's generated file by name and takes an empty image dir as its global config
# dir, so nothing else left beside that file is loaded. Project config stays off, as on v1.
if [ -n "${OPENCODE_CONFIG_DIR:-}" ]; then export OPENCODE_CONFIG="$OPENCODE_CONFIG_DIR/opencode.json"; fi
OPENCODE_CONFIG_DIR=/usr/local/share/opencode2/config OPENCODE_CONFIG_PROJECT_DISABLE=1 \
  exec /usr/local/lib/opencode2/opencode "$@"
