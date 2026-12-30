# Open CoWork: agent instructions

This file is the one manual for every coding agent: Claude Code (through `CLAUDE.md`), OpenCode, Codex and others. Shared rules go here; `CLAUDE.md` holds only what is specific to Claude Code. Keep it under 20,000 characters; lefthook checks the limit.

## What we're building

A self-hosted, multi-user platform for OpenWork-style AI work, with no user cap. It is built only from open-source software, mostly MIT and Apache, and our own clean-room code:

| Piece | What it does |
|---|---|
| `apps/server` | A Hono "org server" that the stock MIT OpenWork desktop app connects to. It handles Pocket ID (OIDC) sign-in, org-pushed models and MCP tools, and per-user OAuth to upstream SaaS. |
| `apps/web` | The admin portal, served under `/admin/` on an internal-only host. |
| ToolHive vMCP | Per-user and per-group MCP tool control with Cedar policies. |
| CLIProxyAPI with the `cpa-key-billing` plugin | Per-user model keys and budgets. |
| gVisor workspaces | Per-user agent-sandbox workspaces running `openwork-server web`, from the image built in `images/workspace`. |
| Automations | CronJobs that run `opencode run`, or scheduled runs on a member's own computer. |

Infrastructure lives in a separate GitOps repo, `home-cluster`. It is deployed by Flux from `.j2` templates.

## Hard rules

Each rule names what enforces it. A rule that is only written down is a candidate for enforcement. `guard.sh` and `settings.json` bind Claude Code sessions only; other agents have no such hook and keep those rules by hand.

1. **Clean room.** Never open, read, search or paste anything under `ee/` in `different-ai/openwork`, or in any fork or clone of it. Server behaviour comes only from the MIT client code (`apps/app`, `apps/desktop`, `apps/server`, `packages/*`) at tag `v0.18.84` (the desktop release in use), its public docs, and the copied parsers in `packages/contract`. If you have seen `ee/` code, say so and don't write the matching server code. *Enforced by: `.claude/hooks/guard.sh`, plus the repo-rules test against `ee/` references in code.*
2. **No licence workarounds.** We don't run, patch or copy OpenWork EE/Den code, and we never bypass licence, plan or enterprise-activation checks. Completing the MIT client's documented activation opt-in is not a bypass: the bootstrap file sets `requireActivation: true` and the member confirms the client's own activation against our server. We never write the activation record ourselves. We build the org side of the MIT client's contract (spec D25).
3. **AI-OS-MultiUser is read-only.** We copy MIT files from it with a header and a `NOTICE` row; we never edit it or run its scripts. *Enforced by: the `settings.json` deny rule, `guard.sh`, and the repo-rules NOTICE test.*
4. **Secrets.** Agents never run `op read`, `op inject`, `op run`, `op item get` or `op document get`. Never print a token, key or secret value. Steps marked **Jason runs** belong to the owner. *Enforced by: `settings.json` deny rules and `guard.sh`.*
5. **This repo is public; planning stays local.**
   - `docs/superpowers/` (spec, plans, handoff, results) and `research/` are gitignored. Never `git add -f` them.
   - Execution evidence goes to `docs/superpowers/results/`.
   - Public docs under `docs/` use placeholders such as `${SECRET_DOMAIN}`. They contain no addresses, node names, vault names or notes on how upstream model accounts are provisioned.

   *Enforced by: `.gitignore`, `guard.sh` (`git add -f`), and the repo-rules scrub test.*
6. **Outward-facing actions need the owner's go:** `git push`, creating repos and PRs, merging, publishing images, and anything that deploys. *Enforced by: `settings.json` ask rules.*
7. **Work in the right repo.** Tasks that change `home-cluster` run in a session opened in `~/dev/home-cluster`, so its own hooks and rules apply. Sessions here write only inside this repo. *Enforced by: `guard.sh` and `settings.json`, for the file tools only. Keep shell commands to it by hand.*

## Where the plan is (local only)

These files are only on the owner's machine and don't exist in a fresh clone:

- `docs/superpowers/HANDOFF.md`: read it first.
- `docs/superpowers/specs/2026-12-07-open-cowork-platform-design.md`: the authoritative design, with its numbered decisions.
- `docs/superpowers/plans/2026-12-07-00-roadmap.md`: plan status and order, the release hold, re-review gates G1–G10, and the Consistency ledger (who produces and who consumes each interface).
- `docs/superpowers/plans/completed/`: plans whose code has merged. A plan moves there when its code tasks are done.
- `docs/superpowers/plans/followups-and-validation.md`: release steps, live checks and waits left after a plan merges.
- `research/`: the evidence behind the spec. The spec wins over research.

Before starting a task marked `⚠ RE-REVIEW (Gn)`, run its gate check. The `plan-gate-check` skill describes how.

## How we work

- **Plans:** run them task by task. TDD: write the failing test, see it fail, implement, see it pass, commit. One task is one commit or a small stack of commits. Don't start a task whose dependency hasn't landed.
- **Interfaces:** the plan that produces an interface names it. Consumers use the producer's names exactly, as listed in the roadmap's ledger. If a name has to change, update the producer plan and the ledger together.
- **Prove it works:** a task is done when its verification command passes against the real artifact. Report failures as they are.
- **Smallest change** that meets the task. No speculative abstractions.

## Conventions

- **Stack** (versions in `mise.toml` and the `package.json` files): Node, pnpm, turbo, TypeScript, Biome, Vitest, Hono, Better Auth, Kysely + pg (PGlite in tests), zod, React + Vite.
- **Errors:** bodies are `{error: "<snake_code>", message?}`. Unknown routes return 404 `{"error":"not_found"}`. A 500 never echoes internal text.
- **Tokens:** opaque, a prefix plus 43 base64url characters: `ocw_s_` desktop session, `ocw_g_` handoff grant, `ocw_m_` MCP, `ocw_k_` model key, `ocw_r_` the secret of a desktop runner token (a base64url JSON head and a dot come before it). Store only SHA-256, except sealed secrets.
- **Encryption:**
  - `seal`/`open` use the `KEY_ENCRYPTION_KEYS` keyring, and every sealed row stores `key_id`.
  - To rotate, prepend a new `kN:` entry.
  - Never alter or remove an id that a row still references.
- **Database:** our tables live in schema `app`, Better Auth's in `auth`. Migrations never change once committed; add a new one (names are reserved in the roadmap ledger). Only `packages/core/src/db` and `packages/core/src/testing` import `kysely`.
- **Copied code:** a header (where the format allows comments) plus a `NOTICE` row. See `.claude/rules/copied-code.md`.
- **Containers:** non-root UID 1000, a read-only root filesystem with `/tmp` as an emptyDir, `linux/amd64`, base images pinned by digest.
- **CI:** GitHub Actions are pinned to commit SHAs.
- **Comments:** only for a non-obvious *why*.

## Commands

- `pnpm install --frozen-lockfile`, then `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm build`.
- PostgreSQL tests (without `TEST_PG_URL` that half is skipped, and the run still passes): `docker run -d --rm --name ocw-pg -e POSTGRES_PASSWORD=test -p 55461:5432 postgres:18`, then `TEST_PG_URL=postgres://postgres:test@localhost:55461/postgres pnpm test`.
- Contract drift against the MIT client: `OPENWORK_SRC=<openwork export at v0.18.84> pnpm --filter @open-cowork/contract test drift`.
- Image: `docker build --platform linux/amd64 -f deploy/Dockerfile -t open-cowork:dev . && deploy/image-check.sh open-cowork:dev`.
- Guard self-test: `.claude/hooks/guard.test.sh`.
- An agent chat's tools and the GitHub coding skill against the pinned OpenCode (skipped without `OPENCODE_BIN`): `OPENCODE_BIN="$(mise which opencode)" pnpm --filter @open-cowork/server exec vitest run src/agents/turn-smoke.test.ts src/workspaces/coding-smoke.test.ts`.
- Admin portal end-to-end: `pnpm -C apps/web e2e` (Playwright).
- Workspace image smoke test: `images/workspace/test.sh` (builds the image unless `IMAGE` is set).
- vMCP image: `docker build --platform linux/amd64 -t open-cowork-vmcp:dev images/vmcp && images/vmcp/image-check.sh open-cowork-vmcp:dev`.
- Mac setup for an organization's users: `scripts/install-macos.sh`.

## Area rules

Path-scoped details live in `.claude/rules/`. Claude Code loads a rule when it opens or edits a matching file with its file tools, `cat` or `head`, but not for a change made by a script or `sed -i`. Then, and in any other agent, read the rule first:

| Rule | Covers |
|---|---|
| `copied-code.md` | AI-OS and OpenWork MIT copies |
| `contract.md` | `packages/contract` |
| `database.md` | migrations and schema |
| `public-docs.md` | `docs/` outside `superpowers/`, and every README |
| `deploy-ci.md` | `deploy/`, `.github/`, `images/` and `renovate.json` |
| `models.md` | `apps/server/src/models`, its fakes and the cpa-key-billing plugin |
