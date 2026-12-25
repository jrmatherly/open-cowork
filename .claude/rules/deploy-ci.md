---
paths:
    - "deploy/**"
    - ".github/**"
    - "images/**"
    - "renovate.json"
---

# Image and CI

- **Image:**
  - `linux/amd64`. The server image (`deploy/Dockerfile`) builds from `docker.io/library/node:24-slim@sha256:<digest>`, the workspace image (`images/workspace/Dockerfile`) from `docker.io/library/node:<version>-bookworm-slim@sha256:<digest>`. Every base image is pinned by digest, and Renovate bumps it.
  - The server's final stage has no `RUN` and runs `USER 1000:1000`, `EXPOSE 8080`, `CMD ["node","--max-old-space-size=192","dist/main.js"]`.
  - It must start with `--read-only --tmpfs /tmp`. `pnpm deploy --prod` needs no flags on pnpm ≥12.2. Strip `src`, tests, tsconfigs and `dist/testing` from the server and from the deployed core.
  - The workspace image's `web` stage builds the web UI from OpenWork's MIT source at the pinned tag and commit (`OPENWORK_VERSION`, `OPENWORK_COMMIT`), never fetches the enterprise directory's files, and stops on a file from outside the MIT tree, npm or our replacements in `images/workspace/web-ui/`.
  - The vMCP image (`images/vmcp/Dockerfile`) builds ToolHive's `cmd/vmcp` from the pinned tag plus `images/vmcp/ocw-mcp-apps.patch`, onto `cgr.dev/chainguard/static` by digest; `images/vmcp/image-check.sh` checks it; it publishes from `vmcp-v<toolhive>-ocw.<n>` tags.
- **Image check:** for the server, `deploy/image-check.sh <image>` asserts the user, the arch, the 8080 port, `/healthz` 200 on a read-only root, and that sources are stripped. Run it in CI before publishing. The workspace image is checked by `images/workspace/test.sh` (port 8787).
- **GitHub Actions:**
  - Every `uses:` is pinned to a full commit SHA with a version comment.
  - `permissions` are least-privilege per job.
  - Publishing needs `packages: write`, `id-token: write` and `attestations: write`, plus a build-provenance attestation.
  - A tag publish checks that the commit is on `main`. A server tag `v<version>` must equal `apps/server/package.json` `version`; the workspace image publishes from `workspace-v<major>.<minor>.<patch>` tags.
  - `actionlint` and `zizmor --offline .github/workflows` must pass; lefthook runs both on workflow changes (mise pins them).
- **The server and workspace ghcr packages are public**, because the repo is. Images never contain secrets or `.env` files. `deploy/check.env` is gitignored.
- Pushing, tagging and publishing are outward-facing: the owner gives the go (`settings.json` ask rules).
- **Server release order:** bump `apps/server/package.json`, fast-forward `main`, push, wait for CI green, `git tag -s v<version>` and push it, wait for the tag run, then read the digest (`docker buildx imagetools inspect`) and run `gh attestation verify --format json` on it. The deploy repo gets the digest only; it deploys at the owner's go there.
