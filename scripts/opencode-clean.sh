#!/usr/bin/env bash
# Runs the pinned OpenCode CLI (mise.toml) with its own config, data, cache and
# state under .opencode-clean/, so a test against the org server can't touch the
# OpenWork desktop's live OpenCode database (~/.local/share/opencode/opencode.db):
# OpenCode 1.x applies its migrations to whatever database it opens.
# Usage: scripts/opencode-clean.sh <opencode args>   e.g. auth login https://cowork.example.com
set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
# Resolve before the XDG change below: mise keeps its own installs under XDG_DATA_HOME.
oc=$(cd "$repo" && mise which opencode)
root="$repo/.opencode-clean"
mkdir -p "$root"/{config/open-cowork,data,cache,state,work}

# The org's /cli page reads ${XDG_CONFIG_HOME:-~/.config}/open-cowork/key; link it rather than copy the key.
if [[ -f "$HOME/.config/open-cowork/key" ]]; then
  ln -sfn "$HOME/.config/open-cowork/key" "$root/config/open-cowork/key"
fi

cd "$root/work"
# mise.toml's bare-run guard would put the database outside the data dir below.
unset OPENCODE_DB
export XDG_CONFIG_HOME="$root/config" XDG_DATA_HOME="$root/data" \
  XDG_CACHE_HOME="$root/cache" XDG_STATE_HOME="$root/state" \
  OPENCODE_DISABLE_PROJECT_CONFIG=1 OPENCODE_DISABLE_CLAUDE_CODE=1 \
  OPENCODE_DISABLE_EXTERNAL_SKILLS=1 OPENCODE_DISABLE_AUTOUPDATE=1
exec "$oc" "$@"
