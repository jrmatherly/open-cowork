#!/usr/bin/env bash
# Checks the licence of every Go module linked into vmcp and collects their licence files into <out dir>.
# Usage, from the ToolHive source with GOOS and GOARCH set: licences.sh <out dir>
set -euo pipefail

out="${1:?usage: licences.sh <out dir>}"

allowed=Apache-2.0,MIT,BSD-2-Clause,BSD-3-Clause,ISC,MPL-2.0
# go-licenses can't classify these permissive licences, so each is pinned to the LICENSE that was read. See README.md.
exempt="\
github.com/segmentio/asm cca993712df289a5958bdef69031a5dac0f951ac15afeb313f9eeea55ed59443
go.opentelemetry.io/otel/exporters/jaeger/internal/third_party/thrift d315e6cdedc07c478de6992027bfb66f220886c6216fd7e9885ced30c3703646"

refuse() {
  echo "refusing: $*" >&2
  exit 1
}

# One line per linked package of another module: import path, module path, module folder, package folder.
packages="$(go list -deps -f '{{with .Module}}{{if not .Main}}{{$.ImportPath}} {{.Path}} {{.Dir}} {{$.Dir}}{{end}}{{end}}' ./cmd/vmcp)"
[ -n "$packages" ] || refuse "go list found no linked modules"

ignore=()
chosen=""
while read -r path pin; do
  linked="$(awk -v p="$path" '!found && index($1 "/", p "/") == 1 { print $1, $4; found = 1 }' <<<"$packages")"
  [ -n "$linked" ] || refuse "$path is no longer linked, so its licence exemption can go"
  read -r import dir <<<"$linked"
  licence="${dir%"${import#"$path"}"}/LICENSE"
  [ -f "$licence" ] || refuse "$path has no LICENSE"
  sum="$(sha256sum "$licence")"
  [ "${sum%% *}" = "$pin" ] || refuse "the LICENSE of $path changed: sha256 ${sum%% *}, pinned $pin"
  ignore+=(--ignore "$path")
  chosen+="$licence"$'\n'
done <<<"$exempt"

go-licenses check ./cmd/vmcp --allowed_licenses="$allowed" "${ignore[@]}" ||
  refuse "a linked module's licence is unknown or not one of $allowed"
go-licenses save ./cmd/vmcp --save_path "$out" "${ignore[@]}" || refuse "go-licenses could not save the licences"

# go-licenses skips a LICENSE it can't classify and takes a README, a NOTICE or a parent folder's file instead.
template="$(mktemp)"
printf '%s' '{{range .}}{{.LicensePath}}{{"\n"}}{{end}}' >"$template"
chosen+="$(go-licenses report ./cmd/vmcp --template "$template" "${ignore[@]}")" || refuse "go-licenses could not report the licences"
rm -f "$template"

# go-licenses drops the extra licence files beside a main one, such as libyaml's.
while read -r import module root dir; do
  found=""
  while :; do
    files="$(find "$dir" -maxdepth 1 -type f \( -iname '*licen[sc]e*' -o -iname 'copying*' -o -iname 'notice*' \) ! -name '*.go')"
    if [ -n "$files" ]; then
      dest="$out/$module${dir#"$root"}"
      mkdir -p "$dest"
      while IFS= read -r file; do cp -f "$file" "$dest/"; done <<<"$files"
      # The file go-licenses tries first. A NOTICE alone is not a licence.
      licence="$(grep -iE '/(licen[sc]e|copying)[^/]*$' <<<"$files" | LC_ALL=C sort | head -1 || true)"
      if [ -z "$found" ] && [ -n "$licence" ]; then
        grep -qxF "$licence" <<<"$chosen" || refuse "go-licenses could not classify the licence of $import in $dir"
        found=1
      fi
    fi
    [ "$dir" != "$root" ] || break
    dir="$(dirname "$dir")"
  done
  [ -n "$found" ] || refuse "$import of $module has no licence file"
done <<<"$packages"

echo "ok: licences of $(cut -d' ' -f2 <<<"$packages" | sort -u | wc -l) linked modules checked and collected"
