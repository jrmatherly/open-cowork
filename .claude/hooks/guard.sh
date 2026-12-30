#!/usr/bin/env bash
# PreToolUse guard for open-cowork. Exit 2 blocks the tool call; stderr is the reason the agent sees.
# The rules it enforces are AGENTS.md "Hard rules" 1, 3, 4, 5 and 7.
set -uo pipefail

block() { printf 'Blocked by .claude/hooks/guard.sh: %s\n' "$1" >&2; exit 2; }
command -v jq >/dev/null || block "jq is required by the guard; install it (brew install jq) and retry"

input=$(cat)
tool=$(jq -er '.tool_name' <<<"$input") || block "the hook input has no tool_name jq can read, so the call can't be checked"
project="${CLAUDE_PROJECT_DIR:-$(pwd)}"
scratch=$(jq -r '.scratchpad_dir // empty' <<<"$input")

# Rule 1: a path or glob that enters an `ee/` tree. This repo never has one, so any match is a clean-room hit.
# The disk is case-insensitive, so this folder and the 1Password binary match in any case. Known limits of a regex
# on command text: globs, split quoting, variables and a recursive read of a clone root still get through.
ee_re='(^|[/{,])[eE][eE]([/},]|$)'
ee_msg="the clean-room rule forbids anything under ee/ in different-ai/openwork. Use the MIT client (apps/, packages/) or packages/contract instead"

case "$tool" in
  Read|Grep|Glob|Edit|Write|NotebookEdit)
    path=$(jq -r '.tool_input.file_path // .tool_input.notebook_path // .tool_input.path // empty' <<<"$input")
    glob=$(jq -r '.tool_input.glob // empty' <<<"$input")
    if [[ "$tool" == "Glob" ]]; then glob=$(jq -r '.tool_input.pattern // empty' <<<"$input"); fi
    [[ "$path" =~ $ee_re || "$glob" =~ $ee_re ]] && block "$ee_msg"
    if [[ "$tool" =~ ^(Edit|Write|NotebookEdit)$ ]]; then
      [[ "$path" == *AI-OS-MutliUser* || "$path" == *AI-OS-MultiUser* ]] \
        && block "AI-OS-MultiUser is read-only. Copy the file into this repo with a header and a NOTICE row (skill copy-from-aios)"
      [[ "$path" != /* ]] && path="$project/$path"
      [[ "$path" == *"/../"* ]] && block "path traversal in $path"
      # Claude's own auto-memory (this project's folder only) and plan files live outside the repo: one .md, no subfolder.
      memdir="$HOME/.claude/projects/${project//[^[:alnum:]]/-}/memory/"
      plandir="$HOME/.claude/plans/"
      [[ "$path" == "$project"/* || ( -n "$scratch" && "$path" == "$scratch"/* ) \
        || ( "$path" == "$memdir"*.md && "${path#"$memdir"}" != */* ) \
        || ( "$path" == "$plandir"*.md && "${path#"$plandir"}" != */* ) ]] \
        || block "this session writes only inside $project. Do home-cluster work in a session opened in ~/dev/home-cluster"
    fi
    ;;
  WebFetch)
    url=$(jq -r '.tool_input.url // empty' <<<"$input")
    # A fork may carry a suffix: GitHub names a second one openwork-1.
    re_ee_url='[oO][pP][eE][nN][wW][oO][rR][kK][^/[:space:]]*/([^[:space:]]*/)?[eE][eE]([/?#]|$)'
    [[ "$url" =~ $re_ee_url ]] && block "$ee_msg"
    ;;
  Bash|mcp__terminal__run_in_terminal)
    cmd=$(jq -r '.tool_input.command // empty' <<<"$input")
    # ee as a whole path segment, so a bare word in a quoted message blocks too.
    re_ee_bash='(^|[^[:alnum:]_.-])[eE][eE]([^[:alnum:]_.-]|$)'
    [[ "$cmd" =~ $re_ee_bash ]] \
      && block "$ee_msg. The bare word blocks anywhere in a command, prose included: reword it, or to search this repo's own text use the Grep tool with a path inside the repo"
    flags="([[:space:]]+--[^[:space:]=]+([=[:space:]](\"[^\"]*\"|'[^']*'|[^-[:space:]][^[:space:]]*))?)*"
    re_op="(^|[;&|(\`[:space:]/\\\"'])[oO][pP][\"']?${flags}[[:space:]]+[\"']?(read|inject|run|(item|document)[\"']?${flags}[[:space:]]+[\"']?get)([^[:alnum:]_-]|\$)"
    [[ "$cmd" =~ $re_op ]] \
      && block "1Password secret reads are owner-only (Jason runs). Describe the step for the owner instead"
    # Global options (with an optional value) may precede the verb; a newline ends the clause.
    q="[\"']?"
    re_git_force="[gG][iI][tT]([[:space:]]+-[^[:space:]]+([[:space:]]+[^-[:space:]][^[:space:]]*)?)*[[:space:]]+(add|stage)([[:space:]]+[^;&|"$'\n'"]*)?[[:space:]]${q}(-f|--f[orce]*|-[a-zA-Z]*f[a-zA-Z]*)${q}([[:space:];&|)]|\$)"
    # A backslash-newline continues the line, so only a bare newline ends the add clause.
    cont=$'\\\n'
    [[ "${cmd//"$cont"/ }" =~ $re_git_force ]] \
      && block "git add -f bypasses .gitignore; docs/superpowers/ and research/ must stay local. Add the files without -f"
    # Case-insensitive disk: match the folder and the commands in any case.
    lc=$(tr '[:upper:]' '[:lower:]' <<<"$cmd")
    # A whole `N>&M` or `N>/dev/null` word writes nothing there, so it isn't a write; `>&1x` (a file) still counts.
    lc=$(sed -E 's/(^|[[:space:]])[0-9]*>(&[0-9]+|[[:space:]]*\/dev\/null)([[:space:]]|[;&|)]|$)/\1\3/g' <<<"$lc")
    aios='ai-os-mu(lti|tli)user'
    re_aios_after="$aios.*(>|tee|sed[[:space:]]+-i|rm[[:space:]]|pnpm|npm|npx|git[[:space:]]+(commit|checkout|reset|push|stash|clean))"
    re_aios_redirect="(>|tee[[:space:]])[^;&|]*$aios"
    re_aios_dest="(cp|mv|rsync|install|ln)[[:space:]][^;&|]*[[:space:]][^[:space:];&|]*${aios}[^[:space:];&|]*[[:space:]]*($|[;&|])"
    [[ "$lc" =~ $re_aios_after || "$lc" =~ $re_aios_redirect || "$lc" =~ $re_aios_dest ]] \
      && block "AI-OS-MultiUser is read-only: no writes, installs, scripts or git changes there"
    ;;
esac
exit 0
