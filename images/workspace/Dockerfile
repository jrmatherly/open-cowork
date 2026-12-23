FROM docker.io/library/node:24.24.0-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS base

# A separate stage, so the downloaded tarball never lands in a layer of the final image.
FROM base AS opencode
ARG OPENCODE_VERSION=1.18.33
ADD --checksum=sha256:440ca65423e99505cf285f8660684503cc54f6f9e6b64cfcd11bf412369be6d5 \
    "https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/opencode-linux-x64-baseline.tar.gz" /tmp/opencode.tar.gz
RUN tar -xzf /tmp/opencode.tar.gz -C /tmp opencode

# The v2 engine. openwork-server 0.18.79 pins 2.4.3 only on its download path; with OPENWORK_OPENCODE2_BIN set
# (engine-v2-preview.ts:305-306 at v0.18.79) it runs this binary unchecked.
FROM base AS opencode2
ARG OPENCODE2_VERSION=v2.6.4
ADD --checksum=sha256:df2551f1e95cb7f2a2582643303693faf09d0cda16689d5f9f7b1ff380bdd170 \
    "https://github.com/anomalyco/opencode/releases/download/${OPENCODE2_VERSION}/opencode-linux-x64-baseline.tar.gz" /tmp/opencode2.tar.gz
RUN tar -xzf /tmp/opencode2.tar.gz -C /tmp opencode

FROM base

# git: OpenCode snapshots and members' own repos; ca-certificates: TLS to the org gateway;
# tini: PID 1 that reaps the agent's orphaned background processes in a long-lived workspace.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git tini \
 && rm -rf /var/lib/apt/lists/*

# The version and its dependency tree come from the lockfile; the package has no install scripts.
COPY openwork-server/package.json openwork-server/package-lock.json /opt/openwork-server/
RUN cd /opt/openwork-server \
 && npm ci --omit=dev --ignore-scripts \
 && npm cache clean --force \
 && ln -s /opt/openwork-server/node_modules/.bin/openwork-server /usr/local/bin/openwork-server

# The entry chunk is cached immutable under a name that changes only with the openwork-server version, so these
# edits change only together with openwork-server/package.json. A drifted anchor or hash fails the build.
RUN --mount=type=bind,source=patch-web-ui.mjs,target=/tmp/patch-web-ui.mjs \
    node /tmp/patch-web-ui.mjs /opt/openwork-server/node_modules/openwork-server \
 && node --check /opt/openwork-server/node_modules/openwork-server/web/assets/app-*.js

COPY --from=opencode --chmod=0755 /tmp/opencode /usr/local/bin/opencode
COPY --from=opencode2 --chmod=0755 /tmp/opencode /usr/local/lib/opencode2/opencode
COPY --chmod=0755 opencode2.sh /usr/local/bin/opencode2
# v1 writes .gitignore into its config dir and answers 500 when it cannot (measured), so it ships with it.
RUN mkdir -p /usr/local/share/opencode2/config /usr/local/share/opencode1/opencode \
 && tar -xzf /opt/openwork-server/node_modules/openwork-server/dist/opencode-plugin-deps-*.tgz \
      -C /usr/local/share/opencode1/opencode \
 && printf 'node_modules\npackage.json\npackage-lock.json\nbun.lock\n.gitignore\n' \
      >/usr/local/share/opencode1/opencode/.gitignore
COPY --chmod=0755 opencode1.sh /usr/local/bin/opencode1

COPY --chmod=0755 entrypoint.sh v2-backup.sh /usr/local/bin/
COPY --chmod=0755 ocw-repo.mjs /usr/local/bin/ocw-repo
COPY skills /usr/local/share/open-cowork/skills
COPY THIRD_PARTY_NOTICES /usr/share/licenses/open-cowork-workspace/THIRD_PARTY_NOTICES

# ENGINE_V2_PREVIEW=chat routes chat to the bundled v2 engine (v1 still runs beside it). AUTO_UPGRADE=0 is a
# no-op while the preview is set, and keeps an emptied preview from upgrading on its own.
# The two DISABLE flags keep prompts off hosted OpenWork inference, outside the org's models and budgets.
ENV HOME=/data \
    OPENWORK_OPENCODE_BIN=/usr/local/bin/opencode1 \
    OPENWORK_OPENCODE2_BIN=/usr/local/bin/opencode2 \
    OPENWORK_ENGINE_V2_PREVIEW=chat \
    OPENWORK_NO_UPDATE_CHECK=1 \
    OPENWORK_ENGINE_AUTO_UPGRADE=0 \
    OPENWORK_DISABLE_FREE_INFERENCE=1 \
    OPENWORK_DISABLE_HOSTED_MODELS=1

USER 1000:1000
EXPOSE 8787
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
