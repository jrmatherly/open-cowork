#!/bin/sh
# openwork-server passes v2 only an env allowlist, so OPENCODE_DISABLE_PROJECT_CONFIG never reaches it.
# This is the switch openwork-server itself sets for v2 (managed-opencode-v2.ts @ v0.18.76): a member's
# project config then cannot add, redirect or reconfigure anything, as on v1. The managed policies stay.
OPENCODE_CONFIG_PROJECT_DISABLE=1 exec /usr/local/lib/opencode2/opencode "$@"
