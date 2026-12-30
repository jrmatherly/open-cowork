---
paths:
    - "apps/**"
    - "packages/**"
    - "deploy/**"
    - ".github/**"
    - "NOTICE"
    - "*.json"
    - "*.toml"
    - ".dockerignore"
    - "pnpm-workspace.yaml"
    - "vitest.*.ts"
---

# Copied code (AI-OS-MultiUser and the OpenWork MIT client)

- **Sources:**
  - AI-OS-MultiUser at `ff1417a8` (MIT, © 2026 Nate Herk). The local path is `~/dev/AI-OS-MutliUser`; note the spelling.
  - OpenWork MIT client at tag `v0.18.84` (MIT, © 2026 Different AI). Copies taken earlier at `cd51d80`, `v0.18.79`, `v0.18.81` or `v0.18.82` keep that in their header and NOTICE section; their bodies are identical at `v0.18.84`, and a file with a block re-copied there says so under its `Copied from` lines. A new copy goes under the NOTICE section for the `v0.18.84` commit. Only `apps/app`, `apps/desktop`, `apps/server` and `packages/*`. **Never `ee/`.**
- **Header** (first lines) for `.ts/.tsx/.mjs`; use `/* */` for `.css`, `<!-- -->` for `.html`, and `#` for `.yml`, `Dockerfile` and ignore files:

  ```ts
  // Copied from AI-OS-MultiUser <source path> @ ff1417a8 (adapted|verbatim).
  // Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
  ```

  OpenWork copies use `// Copied from different-ai/openwork <path> @ v0.18.84 (verbatim function bodies). Copyright (c) 2026 Different AI. MIT License; see NOTICE.`
- **JSON and `mise.toml` carry no header.** JSON has no comments, and the tools reject unknown keys. The `NOTICE` row alone attributes them.
- **Every copy gets a `NOTICE` row:** `destination | source | mode`. The repo-rules test checks both directions: every row's file exists and has its header, and every headed file has a row.
- **Modes:**
  - **verbatim**: byte-for-byte plus the header.
  - **adapted**: trimmed or renamed. Mark the changes that are **new code**, so nobody believes they came from the source. Examples: the audit `before update/delete` trigger, and the `parseAuthSecrets` ≥32-char check.
- Copy with the `copy-from-aios` skill. Never write into the source repo, and never run its scripts or installs there (the guard blocks it).
