@AGENTS.md

## Claude Code specifics

- **Guards:**
  - `.claude/hooks/guard.sh` runs before the file tools, Bash, Monitor, WebFetch and the app's Terminal panel, not before browser or other MCP tools. It exits 2 to block an action and its message says what to do instead.
  - `.claude/settings.json` holds the deny rules (secrets, `op` reads, `git add -f`, edits in AI-OS or through Serena), the ask rules (push, merge, publish) and allow rules for lint, typecheck and test.
  - Don't work around a block. Report it and ask.
- **Skills:**
  - `plan-gate-check`: before any `⚠ RE-REVIEW (Gn)` task.
  - `copy-from-aios`: when copying a file from AI-OS-MultiUser or the OpenWork MIT client.
- **Agent:** `cowork-reviewer` is a read-only review of a diff against these rules and the active plan task. Run it before each commit on a plan task.
- Built-in Explore, Plan and web-fetch subagents don't load this file. Give them the hard rules in their prompt.
