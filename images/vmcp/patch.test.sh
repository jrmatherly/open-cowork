#!/usr/bin/env bash
# Tests patch.sh against the pinned ToolHive tag. Needs network (it clones upstream).
# Usage: images/vmcp/patch.test.sh
# shellcheck disable=SC2329 # the loop at the end calls each case by name
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
patch_sh="$here/patch.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failed=0
pin() { sed -n "s/^ARG $1=//p" "$here/Dockerfile"; }
version="$(pin TOOLHIVE_VERSION)"
commit="$(pin TOOLHIVE_COMMIT)"

# refused <want>: the last run must exit 1 and print <want> as a whole line.
refused() {
  [ "$status" -eq 1 ] && grep -qxF "$1" "$tmp/out"
}

run() {
  status=0
  "$@" >"$tmp/out" 2>&1 || status=$?
}

applies_clean() {
  run "$patch_sh" "$tmp/src"
  [ "$status" -eq 0 ] &&
    grep -qxF "ok: $version (${commit:0:7}…) patched" "$tmp/out" &&
    git -C "$tmp/src" diff --cached --name-only | grep -xF pkg/vmcp/types.go >/dev/null
}

wrong_commit_refused() {
  # The annotated tag object, not the commit it points at.
  local tag_object
  tag_object="$(git ls-remote https://github.com/stacklok/toolhive.git "refs/tags/$version" | cut -f1)"
  [ -n "$tag_object" ] && [ "$tag_object" != "$commit" ] || return 1
  run env TOOLHIVE_COMMIT="$tag_object" "$patch_sh" "$tmp/src"
  refused "refusing: $version is $commit, the Dockerfile pins $tag_object"
}

stale_patch_refused() {
  cp "$here/ocw-mcp-apps.patch" "$tmp/stale.patch" &&
    perl -0pi -e 's/^(\@\@[^\n]*\n) /$1 ocw-stale /m' "$tmp/stale.patch" &&
    ! cmp -s "$here/ocw-mcp-apps.patch" "$tmp/stale.patch" || return 1
  run env PATCH="$tmp/stale.patch" "$patch_sh" "$tmp/src"
  refused "refusing: the patch does not apply to $version"
}

missing_notice_refused() {
  local file=pkg/vmcp/aggregator/aggregator.go
  run "$patch_sh" "$tmp/src"
  [ "$status" -eq 0 ] &&
    sed -i.bak '/Modified by open-cowork/d' "$tmp/src/$file" &&
    rm "$tmp/src/$file.bak" &&
    PATCH="$tmp/p.patch" "$patch_sh" --save "$tmp/src" || return 1
  run env PATCH="$tmp/p.patch" "$patch_sh" "$tmp/src2"
  refused "refusing: changed files without the open-cowork notice: $file"
}

notices_name_the_pin() {
  local file
  for file in "$here/THIRD_PARTY_NOTICES" "$here/../../NOTICE"; do
    grep -qF "$version" "$file" && grep -qF "$commit" "$file" || return 1
  done
}

for case in notices_name_the_pin applies_clean wrong_commit_refused stale_patch_refused missing_notice_refused; do
  tmp="$(mktemp -d "$work/XXXXXX")"
  if "$case"; then
    echo "ok: $case"
  else
    echo "FAIL: $case"
    [ ! -f "$tmp/out" ] || cat "$tmp/out"
    failed=1
  fi
done
exit "$failed"
