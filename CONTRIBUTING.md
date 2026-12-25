# Contributing to Open CoWork

## Clean-room rule

> Do not open, read, search or paste anything under `ee/` in `different-ai/openwork`, or in any fork or package built from it. Server behaviour comes only from the MIT client code (`apps/app`, `apps/desktop`, `apps/server`, `packages/*`) at the tag named in `AGENTS.md`, hard rule 1, its public docs, the fixtures and copied parsers in `packages/contract`. If you have read `ee/` code, say so in your PR and don't write the matching server code. Copied files keep a header naming their source and a row in `NOTICE`; the header formats are in `.claude/rules/copied-code.md`. AI-OS-MultiUser is read-only: copy from it, never change it.

## Development

Requires Node 24 and pnpm 12 (`mise install` sets up the exact versions `mise.toml` pins).

```sh
pnpm install --frozen-lockfile
pnpm lint && pnpm typecheck && pnpm test && pnpm build
```

Run `lefthook install` once after cloning, so the pre-commit checks (shellcheck, actionlint, zizmor and the guard self-test) run before each commit. CI runs them too.
