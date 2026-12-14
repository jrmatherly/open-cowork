#!/usr/bin/env bash
# Runs the pinned OpenCode 2.x CLI (mise.toml) with its own config, data, cache and
# state under .opencode-clean/, so a test against the org server can't touch the
# OpenWork desktop's live OpenCode state (~/.local/share/opencode/opencode.db, which
# also holds the sign-in in 2.x). Every run is standalone: no background service, so
# none is left behind and none collides with yours on its fixed port (49374). HOME
# moves too: 2.x loads global skills from ~/.agents, which no switch turns off. So
# tools it spawns see no ~/.gitconfig, ~/.npmrc or ~/.ssh.
# Usage: scripts/opencode-clean.sh <opencode args>   e.g. auth login https://cowork.example.com
set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)

# Resolve before the XDG and HOME change below: mise keeps its own installs under XDG_DATA_HOME.
oc=$(cd "$repo" && mise which opencode)
root="$repo/.opencode-clean"

mkdir -p "$root"/{config/open-cowork,config/opencode,data,cache,state,home,work}
echo '{"disabled": true}' >"$root/config/opencode/service.json"
# Its own repo, so OpenCode never caches a project id in this repo's .git or treats the repo as the worktree.
[[ -d "$root/work/.git" ]] || git init -q "$root/work"

# The org's /cli page writes the key here; link it rather than copy it.
key="${XDG_CONFIG_HOME:-$HOME/.config}/open-cowork/key"
if [[ -f "$key" ]]; then
  ln -sfn "$key" "$root/config/open-cowork/key"
else
  echo "opencode-clean: no key at $key (the org's /cli page shows how to write it)" >&2
fi

# Tools OpenCode spawns (LSPs, formatters, npx) still find mise's own folders after the XDG and HOME change.
export MISE_DATA_DIR="${MISE_DATA_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/mise}" \
  MISE_CONFIG_DIR="${MISE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/mise}" \
  MISE_STATE_DIR="${MISE_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/mise}"

cd "$root/work"
# mise.toml's bare-run guard would put the database outside the data dir below; the others would add config.
unset OPENCODE_DB OPENCODE_CONFIG OPENCODE_CONFIG_DIR OPENCODE_CONFIG_CONTENT
export HOME="$root/home" XDG_CONFIG_HOME="$root/config" XDG_DATA_HOME="$root/data" \
  XDG_CACHE_HOME="$root/cache" XDG_STATE_HOME="$root/state" \
  OPENCODE_DISABLE_PROJECT_CONFIG=1 OPENCODE_DISABLE_CLAUDE_CODE=1 \
  OPENCODE_DISABLE_AUTOUPDATE=1
exec "$oc" "$@"
