---
paths:
    - "deploy/**"
    - ".github/**"
---

# Image and CI

- **Image:**
  - `linux/amd64`, built from `docker.io/library/node:24-slim@sha256:<digest>`. Every base image is pinned by digest, and Renovate bumps it.
  - The final stage has no `RUN` and runs `USER 1000:1000`, `EXPOSE 8080`, `CMD ["node","--max-old-space-size=192","dist/main.js"]`.
  - It must start with `--read-only --tmpfs /tmp`. `pnpm deploy --prod` needs no flags on pnpm ≥12.2. Strip `src`, tests, tsconfigs and `dist/testing` from the server and from the deployed core.
- **Image check:** `deploy/image-check.sh <image>` asserts the user, the arch, the 8080 port, `/healthz` 200 on a read-only root, and that sources are stripped. Run it in CI before publishing.
- **GitHub Actions:**
  - Every `uses:` is pinned to a full commit SHA with a version comment.
  - `permissions` are least-privilege per job.
  - Publishing needs `packages: write`, `id-token: write` and `attestations: write`, plus a build-provenance attestation.
  - A tag publish checks that the tag equals `apps/server/package.json` `version` and that the commit is on `main`.
  - `actionlint` and `zizmor --offline .github/workflows` must pass; lefthook runs both on workflow changes (mise pins them).
- **The ghcr package is public**, because the repo is. Images never contain secrets or `.env` files. `deploy/check.env` is gitignored.
- Pushing, tagging and publishing are outward-facing: the owner gives the go (`settings.json` ask rules).
