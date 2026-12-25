---
name: copy-from-aios
description: Use when copying or adapting any file from AI-OS-MultiUser (~/dev/AI-OS-MutliUser) or from the MIT OpenWork client (different-ai/openwork apps/ or packages/) into this repo. It adds the attribution header and NOTICE row, keeps the source untouched, and marks new code inside adapted copies. Never use it for anything under openwork ee/, which is forbidden.
argument-hint: "<source path> <destination path> <verbatim|adapted>"
---

# Copy a file with attribution

## Steps

1. **Check the source is allowed.**
   - AI-OS-MultiUser at commit `ff1417a8`. Its checkout may be on another branch, so never copy from the working tree.
   - Or OpenWork at tag `v0.18.82`, under `apps/` or `packages/` only.
   - Anything under `ee/` is forbidden. Stop.
2. **Copy without touching the source.** Extract the source into a new scratch directory, then `cp` from there in a separate command (the guard blocks a file name such as `pnpm-workspace.yaml` beside the AI-OS path). AI-OS: `git -C ~/dev/AI-OS-MutliUser archive ff1417a8 | tar -x -C <dir>`. OpenWork, in a clone that has the tag: `git archive v0.18.82 <source path> | tar -x -C <dir>`. Never edit, install or run scripts in the source repo.
3. **Add the header** if the format allows comments. The formats, and the files that get none, are in `.claude/rules/copied-code.md`.
4. **Adapt only what the plan task says.** For *adapted* copies, mark any genuinely new logic with a short comment: `// new code: <why>`. That way nobody credits it to the source.
5. **Add one `NOTICE` row:** `<destination> | <source path> | <verbatim|adapted>`, in the section for that source.
6. **Verify.**
   - `pnpm --filter @open-cowork/core test repo-rules` passes (NOTICE and header agree both ways).
   - For OpenWork copies, `OPENWORK_SRC=… pnpm --filter @open-cowork/contract test drift` reports 0 differences.

## Output

Report the source, destination, mode, the header added (or "none: JSON"), the NOTICE row, and the test results.
