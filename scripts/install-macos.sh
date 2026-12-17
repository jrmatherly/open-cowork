#!/usr/bin/env bash
# Sets up a Mac for an Open CoWork organization: installs the OpenWork desktop
# app, points it at the organization server, and can install the OpenCode CLI.
# Signing in (passkey, browser) stays a step the person does in the app.
#
#   curl -fsSL https://raw.githubusercontent.com/jrmatherly/open-cowork/<tag>/scripts/install-macos.sh | bash
#
# It asks for the organization server. For an unattended run, set any of:
#   OCW_SERVER       the organization server, e.g. https://cowork.example.com
#   OCW_INSTALL_CLI  yes or no (default: ask, then no)
#   OCW_APPS_DIR     where OpenWork goes (default /Applications, else ~/Applications)
#   OCW_NO_OPEN      set to 1 to skip opening OpenWork at the end
set -euo pipefail

# Different AI's Developer ID team, which signs and notarizes OpenWork.
OPENWORK_TEAM=F5DJWB4CCV
OPENWORK_RELEASES=https://github.com/different-ai/openwork/releases
# The release this server is tested with, used when the server's /v1/app-version is missing or not N.N.N. The server may name another version.
OPENWORK_VERSION=0.18.81
# An https origin and nothing else: no path, quote or control byte reaches the JSON or the terminal.
ORIGIN_RE='^https://[A-Za-z0-9.-]+(:[0-9]+)?$'

say() { printf '%s\n' "$*"; }
die() {
  printf 'open-cowork setup: %s\n' "$*" >&2
  exit 1
}
# Under `curl | bash` stdin is the script, so questions read the terminal.
# /dev/tty can exist with no terminal behind it, hence the open test.
ask() { # <question> <default>
  local answer=""
  if { : </dev/tty; } 2>/dev/null; then read -r -p "$1" answer </dev/tty || answer=""; fi
  printf '%s' "${answer:-$2}"
}
yes_to() { [[ $1 =~ ^[Yy] ]]; }
# The server's latestAppVersion if it is N.N.N, else the pin: nothing else reaches a URL.
tested_version() { # <app-version.json>
  local v
  v=$(plutil -extract latestAppVersion raw -o - "$1" 2>/dev/null || true)
  [[ $v =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || v=$OPENWORK_VERSION
  printf '%s' "$v"
}
newer_than() { [[ $1 != "$2" && $(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -1) == "$1" ]]; }
get() { curl -fsSL --proto '=https' --tlsv1.2 "$@"; }

running() { pgrep -f "$1/Contents/MacOS/" >/dev/null; }
quit_openwork() { # <app path> <why>
  running "$1" || return 0
  yes_to "$(ask "OpenWork is running. Quit it $2? [Y/n] " y)" || die "quit OpenWork, then run this again"
  osascript -e 'quit app "OpenWork"' >/dev/null 2>&1 || true
  for _ in $(seq 1 20); do
    running "$1" || return 0
    sleep 1
  done
  die "OpenWork is still running; quit it, then run this again"
}

# OpenWork's own free models would sit beside the organization's. This desktop setting hides
# them; OPENWORK_* names are stripped before the app sees them, so it is a VITE_ one. The merge
# keeps every other entry (they may be the person's secrets) and never prints the file.
# Prints same, changed, malformed or failed. With an empty <out> it only checks.
merge_env() { # <env.json> <out>
  (
    umask 077
    /usr/bin/osascript -l JavaScript - "$1" "$2" <<'JS'
ObjC.import("Foundation");
function run(argv) {
  const [path, out] = argv;
  const KEY = "VITE_DISABLE_OPENWORK_MODELS";
  const now = Date.now();
  let doc = { schemaVersion: 1, updatedAt: now, variables: [] };
  if ($.NSFileManager.defaultManager.fileExistsAtPath(path)) {
    const text = ObjC.unwrap($.NSString.stringWithContentsOfFileEncodingError(path, $.NSUTF8StringEncoding, null));
    try { doc = JSON.parse(text); } catch (e) { return "malformed"; }
    if (doc === null || typeof doc !== "object" || !Array.isArray(doc.variables)) return "malformed";
  }
  const ours = doc.variables.filter((v) => v && v.key === KEY);
  if (ours.length === 1 && ours[0].value === "1") return "same";
  if (!out) return "changed";
  doc.variables = doc.variables.filter((v) => !(v && v.key === KEY));
  doc.variables.push({ key: KEY, value: "1", updatedAt: now });
  doc.updatedAt = now;
  const ok = $(JSON.stringify(doc, null, 2) + "\n").writeToFileAtomicallyEncodingError(out, false, $.NSUTF8StringEncoding, null);
  return ok ? "changed" : "failed";
}
JS
  ) || echo failed
}

# OpenWork writes its own record of a finished activation into this file, so merge and never replace.
# Prints same, changed or failed. With an empty <out> it only checks.
merge_bootstrap() { # <config> <out> <origin> <api>
  (
    umask 077
    /usr/bin/osascript -l JavaScript - "$@" <<'JS'
ObjC.import("Foundation");
function bootstrapNeedsWrite(doc, origin, api) {
  return !(doc && doc.baseUrl === origin && doc.apiBaseUrl === api && doc.requireActivation === true);
}
function mergeBootstrap(doc, origin, api, now) {
  const kept = doc && typeof doc === "object" && !Array.isArray(doc) ? { ...doc } : {};
  // The app drops these itself when its server changes: they belong to the old one.
  if (kept.baseUrl !== origin) {
    for (const k of ["brandAppName", "brandLogoUrl", "brandIconUrl", "claimLinks", "handoff", "prepared"]) delete kept[k];
  }
  // Activation turns requireSignin on, so it stays on for the same server.
  const requireSignin = kept.baseUrl === origin && kept.requireSignin === true;
  return { ...kept, baseUrl: origin, apiBaseUrl: api, requireSignin, requireActivation: true, writtenAt: now };
}
function run(argv) {
  const [path, out, origin, api] = argv;
  let doc = {};
  if ($.NSFileManager.defaultManager.fileExistsAtPath(path)) {
    const text = ObjC.unwrap($.NSString.stringWithContentsOfFileEncodingError(path, $.NSUTF8StringEncoding, null));
    // Unreadable is not malformed: it may hold the app's record.
    if (typeof text !== "string") return "failed";
    try { doc = JSON.parse(text); } catch (e) { doc = {}; }
  }
  if (!bootstrapNeedsWrite(doc, origin, api)) return "same";
  if (!out) return "changed";
  const next = mergeBootstrap(doc, origin, api, new Date().toISOString());
  const ok = $(JSON.stringify(next, null, 2) + "\n").writeToFileAtomicallyEncodingError(out, false, $.NSUTF8StringEncoding, null);
  return ok ? "changed" : "failed";
}
JS
  ) || echo failed
}

hide_openwork_models() { # <app path>
  local app=$1 envfile result
  envfile="$settings/env.json"
  local next="$envfile.ocw-tmp"
  mkdir -p "$(dirname "$envfile")"
  result=$(merge_env "$envfile" "")
  if [[ $result == changed ]]; then
    # Quit first, then merge the file as the app left it: a running OpenWork writes its own copy back.
    quit_openwork "$app" "so it stops offering OpenWork's free models"
    result=$(merge_env "$envfile" "$next")
  fi
  case $result in
    same) say "OpenWork already hides its own free models." ;;
    changed)
      chmod 600 "$next"
      mv -f "$next" "$envfile"
      say "OpenWork now offers only your organization's models."
      ;;
    malformed) say "Warning: $envfile is not valid OpenWork settings; left it alone. OpenWork may still offer its own free models." ;;
    *)
      rm -f "$next"
      say "Warning: could not update $envfile; OpenWork may still offer its own free models."
      ;;
  esac
}

# Everything runs from main, called on the last line: a download cut short runs nothing.
main() {
  [[ $(uname -s) == Darwin ]] || die "this script is for macOS"
  [[ $EUID -ne 0 ]] || die "run it as yourself, not with sudo"
  (($(sw_vers -productVersion | cut -d. -f1) >= 13)) || die "OpenWork needs macOS 13 or later"
  # hw.optional.arm64, not uname -m: under Rosetta uname reports x86_64.
  local arch=x64
  [[ $(sysctl -n hw.optional.arm64 2>/dev/null || echo 0) == 1 ]] && arch=arm64

  tmp=$(mktemp -d)
  settings="${XDG_CONFIG_HOME:-$HOME/.config}/openwork"
  # The merged copies can hold sign-in tokens, so a stopped run leaves none behind.
  trap 'rm -rf "$tmp" "$settings/desktop-bootstrap.json.ocw-tmp" "$settings/env.json.ocw-tmp"' EXIT

  # 1. The organization server: typed by the person, then checked before anything is installed.
  local server=${OCW_SERVER:-}
  [[ -n $server ]] || server=$(ask "Organization server (for example https://cowork.example.com): " "")
  [[ -n $server ]] || die "no organization server given"
  [[ $server == *://* ]] || server="https://$server"
  server=${server%/}
  [[ $server =~ $ORIGIN_RE ]] || die "the server address must be https://<host>, as in https://cowork.example.com"
  get --max-time 20 "$server/.well-known/opencode" -o "$tmp/wellknown.json" 2>/dev/null ||
    die "$server did not answer as an Open CoWork server; check the address (use the final one if it redirects)"
  local remote origin api
  remote=$(plutil -extract remote_config.url raw -o - "$tmp/wellknown.json" 2>/dev/null) ||
    die "$server is not an Open CoWork server"
  origin=${remote%/api/opencode/config}
  [[ $origin != "$remote" && $origin =~ $ORIGIN_RE ]] || die "$server is not an Open CoWork server"
  # The server names its own address; the app and the CLI must use that one.
  if [[ $origin != "$server" ]]; then
    yes_to "$(ask "$server says its address is $origin. Use $origin? [Y/n] " y)" ||
      die "stopped; run this again with the address you want"
  fi
  api=$origin
  if get --max-time 20 "$origin/api/runtime-config" -o "$tmp/runtime.json" 2>/dev/null; then
    api=$(plutil -extract denApiUrl raw -o - "$tmp/runtime.json" 2>/dev/null || echo "$origin")
    [[ $api =~ $ORIGIN_RE ]] || api=$origin
  fi
  say "Organization server: $origin"

  # 2. OpenWork: the tested release, checked against its manifest and its signature.
  local apps=${OCW_APPS_DIR:-/Applications}
  [[ -w $apps ]] || apps="$HOME/Applications"
  mkdir -p "$apps"
  local target="$apps/OpenWork.app"
  if [[ $apps != /Applications && -d /Applications/OpenWork.app ]]; then
    say "Note: /Applications/OpenWork.app also exists; this script sets up $target. Remove the other one to avoid confusion."
  fi
  get --max-time 5 "$api/v1/app-version" -o "$tmp/app-version.json" 2>/dev/null || true
  local version zip sha installed=""
  version=$(tested_version "$tmp/app-version.json")
  [[ -d $target ]] && installed=$(defaults read "$target/Contents/Info" CFBundleShortVersionString 2>/dev/null || true)

  if [[ $installed == "$version" ]]; then
    say "OpenWork $version is already in $apps."
  elif newer_than "$installed" "$version"; then
    say "OpenWork $installed is newer than the tested $version; leaving it."
  else
    get "$OPENWORK_RELEASES/download/v$version/latest-mac.yml" -o "$tmp/latest-mac.yml" ||
      die "could not read OpenWork $version's release manifest"
    [[ $(awk '/^version:/ {print $2; exit}' "$tmp/latest-mac.yml") == "$version" ]] ||
      die "OpenWork's release manifest is not for $version"
    zip="openwork-mac-$arch-$version.zip"
    sha=$(awk -v f="$zip" '$1 == "-" && $2 == "url:" && $3 == f {getline; print $2; exit}' "$tmp/latest-mac.yml")
    [[ -n $sha ]] || die "OpenWork's release manifest has no $arch build"
    say "Downloading OpenWork $version ($arch)..."
    get --progress-bar "$OPENWORK_RELEASES/download/v$version/$zip" -o "$tmp/$zip"
    [[ $(shasum -a 512 "$tmp/$zip" | cut -d' ' -f1 | xxd -r -p | base64) == "$sha" ]] ||
      die "the download does not match OpenWork's release manifest"
    ditto -x -k "$tmp/$zip" "$tmp/unzipped"
    local app
    app=$(find "$tmp/unzipped" -maxdepth 1 -name '*.app' -print -quit)
    [[ -n $app ]] || die "the OpenWork download holds no app"
    codesign --verify --deep --strict \
      -R="anchor apple generic and certificate leaf[subject.OU] = \"$OPENWORK_TEAM\"" "$app" 2>/dev/null ||
      die "OpenWork is not signed by its developer"
    spctl -a -t exec "$app" 2>/dev/null || die "macOS does not accept OpenWork as notarized"
    quit_openwork "$target" "to update it"
    # Copy beside the old app first, so a failed copy leaves the old one in place.
    rm -rf "$apps/.OpenWork.app.new"
    ditto "$app" "$apps/.OpenWork.app.new"
    rm -rf "$target" || die "could not replace $target; is it owned by another user?"
    mv "$apps/.OpenWork.app.new" "$target"
    say "Installed OpenWork $version in $apps."
  fi

  # 3. Point OpenWork at the organization and turn on its own activation step. The app reads this file when it starts.
  local config current="" result
  config="$settings/desktop-bootstrap.json"
  local next="$config.ocw-tmp"
  mkdir -p "$(dirname "$config")"
  [[ -f $config ]] && current=$(plutil -extract baseUrl raw -o - "$config" 2>/dev/null || true)
  result=$(merge_bootstrap "$config" "" "$origin" "$api")
  if [[ $result == changed ]]; then
    if [[ -n $current && $current != "$origin" ]]; then
      yes_to "$(ask "OpenWork points at another server. Switch it to $origin? [y/N] " n)" ||
        die "left OpenWork pointing at its current server"
    fi
    # Quit first, then merge the file as the app left it.
    quit_openwork "$target" "so it picks up the new settings"
    result=$(merge_bootstrap "$config" "$next" "$origin" "$api")
  fi
  case $result in
    same) say "OpenWork already points at $origin." ;;
    changed)
      chmod 600 "$next"
      # -f: without it mv asks about a read-only file, and a "no" looks like success.
      mv -f "$next" "$config" || {
        rm -f "$next"
        die "could not update $config; left it as it was"
      }
      if [[ -n $current && $current != "$origin" ]]; then
        say "OpenWork now points at $origin. If it was linked to another server it may not ask again."
      else
        say "OpenWork now points at $origin. If it asks you to link it, sign in, then confirm Link OpenWork Enterprise. If you cancel, quit OpenWork and open it again before you retry."
      fi
      ;;
    *)
      rm -f "$next"
      die "could not update $config; left it as it was"
      ;;
  esac
  hide_openwork_models "$target"

  # 4. The OpenCode CLI (optional).
  local cli=${OCW_INSTALL_CLI:-}
  [[ -n $cli ]] || cli=$(ask "Also install the OpenCode command-line tool? [y/N] " n)
  if yes_to "$cli"; then
    # Its own database: OpenCode would otherwise create the one the desktop app reads
    # (1.x migrates it; 2.x adds session_v2, which the desktop reads as v2 history and
    # then refuses v1 chats).
    local db="$HOME/.local/share/opencode/cli.db"
    local lines rc=""
    # shellcheck disable=SC2016 # $HOME and $PATH are for the shell that reads the profile.
    lines=$(printf 'export OPENCODE_DB="%s"\nexport PATH="$HOME/.opencode/bin:$PATH"' "$db")
    case ${SHELL##*/} in
      zsh) rc="${ZDOTDIR:-$HOME}/.zshrc" ;;
      bash) rc="$HOME/.bash_profile" ;;
    esac
    if [[ -z $rc ]]; then
      say "Add these two lines to your shell's startup file, then open a new terminal:"
      say "$lines"
    elif ! grep -qs 'OPENCODE_DB=' "$rc"; then
      printf '\n# Open CoWork: the OpenCode CLI keeps its own database and lives in ~/.opencode/bin.\n%s\n' "$lines" >>"$rc"
    fi
    export OPENCODE_DB="$db"
    # OpenCode's own installer, which installs the newest 1.x release (2.x ships as @opencode/cli; this server is tested with 1.19.6 and 2.5.1).
    get https://opencode.ai/install -o "$tmp/opencode-install"
    bash "$tmp/opencode-install" --no-modify-path
    say "OpenCode CLI installed. Open a new terminal window to use it."
    say "To connect it, open $origin/cli, reveal your key, and run the lines that page shows."
  fi

  say ""
  if [[ ${OCW_NO_OPEN:-} == 1 ]]; then
    say "Done. Next: open OpenWork and sign in with your passkey."
  else
    say "Done. Next: in OpenWork, sign in with your passkey."
    open "$target"
  fi
}

main "$@"
