#!/usr/bin/env bash
# Table test for guard.sh. Each case: expected exit code, then the hook's stdin JSON.
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
export CLAUDE_PROJECT_DIR="$PWD"
P="$PWD"
fail=0

check() {
  local want=$1 json=$2 got
  printf '%s' "$json" | .claude/hooks/guard.sh >/dev/null 2>&1; got=$?
  if [[ $got -ne $want ]]; then echo "FAIL want=$want got=$got $json"; fail=1; fi
}

# Clean room
check 2 '{"tool_name":"Read","tool_input":{"file_path":"/tmp/ow/repo/ee/apps/den-api/src/x.ts"}}'
check 2 '{"tool_name":"Grep","tool_input":{"pattern":"token","path":"/tmp/ow/repo","glob":"ee/**"}}'
check 2 '{"tool_name":"Glob","tool_input":{"pattern":"**/ee/**/*.ts"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"cat /tmp/ow/repo/ee/LICENSE"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"cd /tmp/ow/repo && ls ee/apps"}}'
check 0 '{"tool_name":"Read","tool_input":{"file_path":"/tmp/ow/repo/apps/app/src/app/lib/den.ts"}}'
check 0 '{"tool_name":"Grep","tool_input":{"pattern":"ee/","path":"'"$P"'/docs"}}'
check 0 '{"tool_name":"Read","tool_input":{"file_path":"'"$P"'/packages/core/src/free/x.ts"}}'
# Secrets
check 2 '{"tool_name":"Bash","tool_input":{"command":"op read op://vault/item/field"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"echo x && op item get foo"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"op run -- env"}}'
check 0 '{"tool_name":"Bash","tool_input":{"command":"pnpm test --filter op"}}'
# git add -f
check 2 '{"tool_name":"Bash","tool_input":{"command":"git add -f docs/superpowers/HANDOFF.md"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"git -C . add --force research"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"git add -Af"}}'
check 0 '{"tool_name":"Bash","tool_input":{"command":"git add -A && git commit -m \"feat: x\""}}'
# AI-OS-MultiUser read-only
check 2 '{"tool_name":"Edit","tool_input":{"file_path":"/Users/x/dev/AI-OS-MutliUser/package.json"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"cd ~/dev/AI-OS-MutliUser && pnpm install"}}'
check 0 '{"tool_name":"Read","tool_input":{"file_path":"/Users/x/dev/AI-OS-MutliUser/package.json"}}'
check 0 '{"tool_name":"Bash","tool_input":{"command":"cat ~/dev/AI-OS-MutliUser/LICENSE"}}'
check 0 '{"tool_name":"Bash","tool_input":{"command":"cp ~/dev/AI-OS-MutliUser/tsconfig.base.json ./tsconfig.base.json"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"echo hi > ~/dev/AI-OS-MutliUser/x"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"cp ./x ~/dev/AI-OS-MutliUser/x"}}'
check 2 '{"tool_name":"Bash","tool_input":{"command":"echo y | tee ~/dev/AI-OS-MutliUser/x"}}'
# Writes stay in this repo
check 2 '{"tool_name":"Write","tool_input":{"file_path":"/Users/x/dev/home-cluster/template/x.j2"}}'
check 0 '{"tool_name":"Write","tool_input":{"file_path":"'"$P"'/apps/server/src/x.ts"}}'
check 0 '{"tool_name":"Write","tool_input":{"file_path":"apps/server/src/x.ts"}}'
check 0 '{"tool_name":"Write","scratchpad_dir":"/tmp/scratch","tool_input":{"file_path":"/tmp/scratch/a.md"}}'
check 2 '{"tool_name":"Write","tool_input":{"file_path":"'"$P"'/../evil.ts"}}'

[[ $fail -eq 0 ]] && echo "guard.test.sh: all cases pass"
exit $fail
