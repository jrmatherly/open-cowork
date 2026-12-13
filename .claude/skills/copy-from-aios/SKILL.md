---
name: copy-from-aios
description: Use when copying or adapting any file from AI-OS-MultiUser (~/dev/AI-OS-MutliUser) or from the MIT OpenWork client (different-ai/openwork apps/ or packages/) into this repo. It adds the attribution header and NOTICE row, keeps the source untouched, and marks new code inside adapted copies. Never use it for anything under openwork ee/, which is forbidden.
argument-hint: "<source path> <destination path> <verbatim|adapted>"
---

# Copy a file with attribution

## Steps

1. **Check the source is allowed.**
   - AI-OS-MultiUser at commit `ff1417a8` (`git -C ~/dev/AI-OS-MutliUser rev-parse HEAD` must start with `ff1417a8`; if not, stop and tell the owner).
   - Or OpenWork at tag `v0.18.79`, under `apps/` or `packages/` only.
   - Anything under `ee/` is forbidden. Stop.
2. **Copy without touching the source.** Use the Read tool or `cp <source> <destination>`. Never edit, install or run scripts in the source repo.
3. **Add the header** if the format allows comments. The formats are in `.claude/rules/copied-code.md`.
   - AI-OS: `// Copied from AI-OS-MultiUser <source path> @ ff1417a8 (verbatim|adapted).` followed by `// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.`
   - OpenWork: `// Copied from different-ai/openwork <path> @ v0.18.79 (verbatim function bodies). Copyright (c) 2026 Different AI. MIT License; see NOTICE.`
   - JSON and `mise.toml` get no header.
4. **Adapt only what the plan task says.** For *adapted* copies, mark any genuinely new logic with a short comment: `// new code: <why>`. That way nobody credits it to the source.
5. **Add one `NOTICE` row:** `<destination> | <source path> | <verbatim|adapted>`, in the section for that source.
6. **Verify.**
   - `pnpm --filter @open-cowork/core test repo-rules` passes (NOTICE and header agree both ways).
   - For OpenWork copies, `OPENWORK_SRC=… pnpm --filter @open-cowork/contract test drift` reports 0 differences.

## Output

Report the source, destination, mode, the header added (or "none: JSON"), the NOTICE row, and the test results.
