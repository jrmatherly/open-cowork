# Copied from AI-OS-MultiUser deploy/Containerfile @ ff1417a8 (adapted).
# Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
# Built from the repository root:
#   docker build --platform linux/amd64 -f deploy/Dockerfile -t open-cowork:dev .
# The build stage runs on the builder's own platform, and its output is JavaScript, so building for another
# architecture needs no emulator: the final stage has no RUN.
ARG BUILDPLATFORM
FROM --platform=$BUILDPLATFORM docker.io/library/node:24-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS build
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/core/package.json packages/core/
# new code: the contract package is a workspace member here.
COPY packages/contract/package.json packages/contract/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile
COPY packages/core packages/core
# new code: the contract package is a workspace member here.
COPY packages/contract packages/contract
COPY apps/server apps/server
COPY apps/web apps/web
RUN pnpm -r run build
# The server and its production dependencies, with @open-cowork/core and contract copied in. Test helpers and sources stay out.
# contract/fixtures stays: the package reads it when it is imported.
RUN pnpm --filter @open-cowork/server deploy --prod /out/apps/server \
 && cd /out/apps/server \
 && core="$(readlink -f node_modules/@open-cowork/core)" \
 && contract="$(readlink -f node_modules/@open-cowork/contract)" \
 && rm -rf src dist/testing .turbo tsconfig*.json vitest.config.ts pnpm-lock.yaml pnpm-workspace.yaml \
      "$core/src" "$core/dist/testing" "$core"/tsconfig*.json "$core/vitest.config.ts" \
      "$contract/src" "$contract/scripts" "$contract"/tsconfig*.json "$contract/vitest.config.ts" \
 && mkdir -p /out/apps/web \
 && cp -r /src/apps/web/dist /out/apps/web/dist

FROM docker.io/library/node:24-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
ENV NODE_ENV=production
# The server finds the web build at ../../web/dist from its own dist.
COPY --from=build /out /app
WORKDIR /app/apps/server
USER 1000:1000
# new code: the org server listens on 8080.
EXPOSE 8080
# new code: a heap cap that fits the pod's memory limit.
CMD ["node", "--max-old-space-size=192", "dist/main.js"]
