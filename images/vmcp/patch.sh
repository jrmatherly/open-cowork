#!/usr/bin/env bash
# Clones the pinned ToolHive tag into <dir> and applies our patch, or saves <dir>'s changes back to it.
# Usage: images/vmcp/patch.sh <dir>
#        images/vmcp/patch.sh --save <dir>
# TOOLHIVE_VERSION and TOOLHIVE_COMMIT default to the Dockerfile's ARGs; PATCH overrides the patch file.
set -euo pipefail

usage="usage: images/vmcp/patch.sh [--save] <dir>"
here="$(cd "$(dirname "$0")" && pwd)"
patch="${PATCH:-$here/ocw-mcp-apps.patch}"

if [ "${1:-}" = "--save" ]; then
  dir="${2:?$usage}"
  git -C "$dir" add -A
  if git -C "$dir" diff --cached --quiet; then
    echo "refusing: $dir has no changes to save" >&2
    exit 1
  fi
  git -C "$dir" diff --cached --binary >"$patch"
  exit 0
fi
dir="${1:?$usage}"

refuse() {
  echo "refusing: $*" >&2
  exit 1
}

arg() { sed -n "s/^ARG $1=//p" "$here/Dockerfile"; }
version="${TOOLHIVE_VERSION:-$(arg TOOLHIVE_VERSION)}"
commit="${TOOLHIVE_COMMIT:-$(arg TOOLHIVE_COMMIT)}"

git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$version" \
  https://github.com/stacklok/toolhive.git "$dir" || refuse "cannot clone ToolHive $version into $dir"
head="$(git -C "$dir" rev-parse HEAD)"
[ "$head" = "$commit" ] || refuse "$version is $head, the Dockerfile pins $commit"

[ -r "$patch" ] || refuse "cannot read $patch"
if ! errors="$(git -C "$dir" apply --check - <"$patch" 2>&1)"; then
  echo "refusing: the patch does not apply to $version" >&2
  echo "$errors" >&2
  exit 1
fi
git -C "$dir" apply - <"$patch"
git -C "$dir" add -A

changed="$(git -C "$dir" diff --cached --name-only --diff-filter=d)"
missing=""
while IFS= read -r file; do
  grep -q 'Modified by open-cowork' "$dir/$file" || missing="$missing $file"
done <<<"$changed"
[ -z "$missing" ] || refuse "changed files without the open-cowork notice:$missing"

echo "ok: $version (${commit:0:7}…) patched"
