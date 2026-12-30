#!/usr/bin/env bash
# Table test for guard.sh. Each case: expected exit code, then the hook's stdin JSON.
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
export CLAUDE_PROJECT_DIR="$PWD"
P="$PWD"
fail=0

run() {
  local want=$1 input=$2 got
  printf '%s' "$input" | .claude/hooks/guard.sh >/dev/null 2>&1; got=$?
  if [[ $got -ne $want ]]; then echo "FAIL want=$want got=$got $input"; fail=1; fi
}
check() {
  jq -e . <<<"$2" >/dev/null 2>&1 || { echo "FAIL malformed case JSON: $2"; fail=1; return; }
  run "$@"
}

# Clean room
check 2 '{"tool_name":"Read","tool_input":{"file_path":"/tmp/ow/repo/ee/apps/den-api/src/x.ts"}}'
check 2 '{"tool_name":"Grep","tool_input":{"pattern":"token","path":"/tmp/ow/repo","glob":"ee/**"}}'
check 2 '{"tool_name":"Glob","tool_input":{"pattern":"**/ee/**/*.ts"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"cat /tmp/ow/repo/ee/LICENSE"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"cd /tmp/ow/repo && ls ee/apps"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"ls /tmp/openwork/ee"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"git show v0.18.79:ee/x.ts"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"ls {ee,apps}/"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"cat /tmp/ow/repo/EE/LICENSE"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"ls Ee/apps"}}'
check 2 '{"tool_name":"Read","tool_input":{"file_path":"/tmp/ow/repo/EE/apps/x.ts"}}'
check 2 '{"tool_name":"Glob","tool_input":{"pattern":"**/Ee/**/*.ts"}}'
check 2 '{"tool_name":"Glob","tool_input":{"pattern":"**/{ee,apps}/**/*.ts","path":"/tmp/ow/repo"}}'
check 2 '{"tool_name":"Grep","tool_input":{"pattern":"token","path":"/tmp/ow/repo","glob":"eE/**"}}'
# A bare ee word blocks even inside a quoted message: the guard can't tell prose from a path argument.
check 2 '{"tool_name":"Bash","tool_input":{"command":"git commit -m \"skip the ee tree\""}}'
check 0 '{"tool_name":"Bash","tool_input":{"command":"git commit -m \"fix: see the fee table\""}}'
check 0 '{"tool_name":"Bash","tool_input":{"command":"ls ./deep/"}}'
check 0 '{"tool_name":"Bash","tool_input":{"command":"LANG=et_EE.UTF-8 date"}}'
check 0 '{"tool_name":"Bash","tool_input":{"command":"echo y | tee x"}}'
check 0 '{"tool_name":"Read","tool_input":{"file_path":"/tmp/ow/repo/apps/app/src/app/lib/den.ts"}}'
check 0 '{"tool_name":"Grep","tool_input":{"pattern":"ee/","path":"'"$P"'/docs"}}'
check 0 '{"tool_name":"Read","tool_input":{"file_path":"'"$P"'/packages/core/src/free/x.ts"}}'
# A fetched page: only OpenWork's folder, since other sites have an /ee/ path of their own.
check 2 '{"tool_name":"WebFetch","tool_input":{"url":"https://github.com/different-ai/openwork/tree/dev/ee","prompt":"x"}}'
check 2 '{"tool_name":"WebFetch","tool_input":{"url":"https://github.com/someone/openwork-1/tree/dev/ee","prompt":"x"}}'
check 2 '{"tool_name":"WebFetch","tool_input":{"url":"https://raw.githubusercontent.com/different-ai/OpenWork/dev/EE/LICENSE","prompt":"x"}}'
check 2 '{"tool_name":"WebFetch","tool_input":{"url":"https://api.github.com/repos/different-ai/openwork/contents/ee?ref=dev","prompt":"x"}}'
check 0 '{"tool_name":"WebFetch","tool_input":{"url":"https://github.com/different-ai/openwork/blob/v0.18.82/apps/app/package.json","prompt":"skip ee/"}}'
check 0 '{"tool_name":"WebFetch","tool_input":{"url":"https://docs.gitlab.com/ee/ci/","prompt":"x"}}'
# The app's Terminal panel runs shell commands too, and no Bash permission rule applies there.
check 2 '{"tool_name":"mcp__terminal__run_in_terminal","tool_input":{"command":"op read op://vault/item/field"}}'
check 2 '{"tool_name":"mcp__terminal__run_in_terminal","tool_input":{"command":"ls /tmp/openwork/ee"}}'
check 0 '{"tool_name":"mcp__terminal__run_in_terminal","tool_input":{"command":"pnpm test"}}'
# Secrets
check 2 '{"tool_name":"Bash","tool_input":{"command":"op read op://vault/item/field"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"echo x && op item get foo"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"op run -- env"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"/opt/homebrew/bin/op read x"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"\"op\" read x"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"op --account x read y"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"op --account \"My Acct\" read x"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"\\op read x"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"op \"read\" x"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"op '\''read'\'' x"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"op item --account x get foo"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"op document --vault=x get foo"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"op \"item\" get foo"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"op '\''document'\'' get foo"}}'
# shellcheck disable=SC2016
check 2 '{"tool_name":"Bash","tool_input":{"command":"x=$(cat t|op inject)"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"cat t|op inject>out"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"op inject<t.env"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"OP read x"}}'
check 0 '{"tool_name":"Bash","tool_input":{"command":"pnpm test --filter op"}}'
check 0 '{"tool_name":"Bash","tool_input":{"command":"op --version"}}'
check 0 '{"tool_name":"Bash","tool_input":{"command":"op item list"}}'
# Hook input jq can't parse must block, not pass.
run 2 'not json'
run 2 ''
run 2 '{"tool_input":{"command":"ls"}}'
# git add -f
check 2 '{"tool_name":"Bash","tool_input":{"command":"git add -f docs/superpowers/HANDOFF.md"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"git -C . add --force research"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"git add -Af"}}'
check 0 '{"tool_name":"Bash","tool_input":{"command":"git add -A && git commit -m \"feat: x\""}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"GIT add -f docs/superpowers/HANDOFF.md"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"git add --forc research"}}'
check 0 '{"tool_name":"Bash","tool_input":{"command":"git add -A\ngit commit -F msg.txt"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"git add x --force;ls"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"git add \"-f\" x"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"git --no-pager add -f x"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"git stage -f x"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"git add x \\\n  -f y"}}'
check 0 '{"tool_name":"Bash","tool_input":{"command":"git add -A\ngit commit -m \"fix: handle -f flag\""}}'
check 0 '{"tool_name":"Bash","tool_input":{"command":"git add x\ngit push --force"}}'
check 0 '{"tool_name":"Bash","tool_input":{"command":"git add --fixup x"}}'
# AI-OS-MultiUser read-only
check 2 '{"tool_name":"Edit","tool_input":{"file_path":"/Users/x/dev/AI-OS-MutliUser/package.json"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"cd ~/dev/AI-OS-MutliUser && pnpm install"}}'
check 0 '{"tool_name":"Read","tool_input":{"file_path":"/Users/x/dev/AI-OS-MutliUser/package.json"}}'
check 0 '{"tool_name":"Bash","tool_input":{"command":"cat ~/dev/AI-OS-MutliUser/LICENSE"}}'
check 0 '{"tool_name":"Bash","tool_input":{"command":"cp ~/dev/AI-OS-MutliUser/tsconfig.base.json ./tsconfig.base.json"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"echo hi > ~/dev/AI-OS-MutliUser/x"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"cp ./x ~/dev/AI-OS-MutliUser/x"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"echo y | tee ~/dev/AI-OS-MutliUser/x"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"cd ~/dev/ai-os-mutliuser && pnpm install"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"echo hi > ~/dev/AI-OS-MUTLIUSER/x"}}'
check 0 '{"tool_name":"Bash","tool_input":{"command":"cat ~/dev/ai-os-mutliuser/LICENSE"}}'
check 0 '{"tool_name":"Bash","tool_input":{"command":"grep -rn x ~/dev/AI-OS-MutliUser/apps 2>&1"}}'
check 0 '{"tool_name":"Bash","tool_input":{"command":"ls ~/dev/AI-OS-MutliUser 2>/dev/null"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"ls ~/dev/AI-OS-MutliUser 2>&1 > ~/dev/AI-OS-MutliUser/x"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"cd ~/dev/ai-os-mutliuser && echo x >&1x"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"cd ~/dev/ai-os-mutliuser && echo x 2>/dev/nullx"}}'
check 0 '{"tool_name":"Bash","tool_input":{"command":"grep -rn x ~/dev/ai-os-mutliuser 2>/dev/null; echo done"}}'
# Writes stay in this repo
check 2 '{"tool_name":"Write","tool_input":{"file_path":"/Users/x/dev/home-cluster/template/x.j2"}}'
check 0 '{"tool_name":"Write","tool_input":{"file_path":"'"$P"'/apps/server/src/x.ts"}}'
check 0 '{"tool_name":"Write","tool_input":{"file_path":"apps/server/src/x.ts"}}'
check 0 '{"tool_name":"Write","scratchpad_dir":"/tmp/scratch","tool_input":{"file_path":"/tmp/scratch/a.md"}}'
check 2 '{"tool_name":"Write","tool_input":{"file_path":"'"$P"'/../evil.ts"}}'
check 2 '{"tool_name":"Write","tool_input":{"file_path":"../evil.ts"}}'
M="$HOME/.claude/projects/${P//[^[:alnum:]]/-}/memory"
check 0 '{"tool_name":"Write","tool_input":{"file_path":"'"$M"'/note.md"}}'
check 2 '{"tool_name":"Write","tool_input":{"file_path":"'"$HOME"'/.claude/projects/-Users-x-dev-other/memory/note.md"}}'
check 2 '{"tool_name":"Write","tool_input":{"file_path":"'"$M"'/sub/note.md"}}'
check 2 '{"tool_name":"Write","tool_input":{"file_path":"'"$M"'/note.sh"}}'
check 2 '{"tool_name":"Write","tool_input":{"file_path":"'"$HOME"'/.claude/plans/sub/plan.md"}}'
check 0 '{"tool_name":"Write","tool_input":{"file_path":"'"$HOME"'/.claude/plans/plan.md"}}'
check 2 '{"tool_name":"Write","tool_input":{"file_path":"'"$HOME"'/.claude/settings.json"}}'
check 2 '{"tool_name":"Write","tool_input":{"file_path":"'"$HOME"'/.claude/projects/x/memory/../../../evil.md"}}'

# The guard sees only the tools the matcher names. `Bash` brings Monitor's commands with it (Claude Code 2.1.314 and later).
matcher=$(jq -r '.hooks.PreToolUse[].matcher' .claude/settings.json)
for t in Read Grep Glob Edit Write NotebookEdit Bash WebFetch mcp__terminal__run_in_terminal; do
  [[ "|$matcher|" == *"|$t|"* ]] || { echo "FAIL settings.json: no guard on $t"; fail=1; }
done

[[ $fail -eq 0 ]] && echo "guard.test.sh: all cases pass"
exit $fail
