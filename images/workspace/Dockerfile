FROM docker.io/library/node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c AS base

# A separate stage, so the downloaded tarball never lands in a layer of the final image.
FROM base AS opencode
ARG OPENCODE_VERSION=1.18.33
ADD --checksum=sha256:440ca65423e99505cf285f8660684503cc54f6f9e6b64cfcd11bf412369be6d5 \
    "https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/opencode-linux-x64-baseline.tar.gz" /tmp/opencode.tar.gz
RUN tar -xzf /tmp/opencode.tar.gz -C /tmp opencode

# The v2 engine: the artifact openwork-server 0.18.79 pins (opencode-v2-artifacts.json, linux-x64-baseline;
# this sha256 is of the tarball whose sha512 the manifest lists).
FROM base AS opencode2
ADD --checksum=sha256:802cd5f4e1a974380b3cb2fa6c2f087374fd1f0ec971891ab694d45389ba7ae0 \
    "https://registry.npmjs.org/@opencode/cli-linux-x64-baseline/-/cli-linux-x64-baseline-2.4.3.tgz" /tmp/opencode2.tgz
RUN tar -xzf /tmp/opencode2.tgz -C /tmp package/bin/opencode

FROM base
ARG OPENWORK_SERVER_VERSION=0.18.79

# git: OpenCode snapshots and members' own repos; ca-certificates: TLS to the org gateway;
# tini: PID 1 that reaps the agent's orphaned background processes in a long-lived workspace.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git tini \
 && rm -rf /var/lib/apt/lists/*

RUN npm install -g "openwork-server@${OPENWORK_SERVER_VERSION}" \
 && npm cache clean --force

# The entry chunk is cached immutable under a name that changes only with the openwork-server version, so
# these edits change only together with OPENWORK_SERVER_VERSION. A drifted anchor or hash fails the build.
RUN --mount=type=bind,source=patch-web-ui.mjs,target=/tmp/patch-web-ui.mjs \
    node /tmp/patch-web-ui.mjs /usr/local/lib/node_modules/openwork-server \
 && node --check /usr/local/lib/node_modules/openwork-server/web/assets/app-*.js

COPY --from=opencode --chmod=0755 /tmp/opencode /usr/local/bin/opencode
COPY --from=opencode2 --chmod=0755 /tmp/package/bin/opencode /usr/local/lib/opencode2/opencode
COPY --chmod=0755 opencode2.sh /usr/local/bin/opencode2
# v1 writes .gitignore into its config dir and answers 500 when it cannot (measured), so it ships with it.
RUN mkdir -p /usr/local/share/opencode2/config /usr/local/share/opencode1/opencode \
 && tar -xzf /usr/local/lib/node_modules/openwork-server/dist/opencode-plugin-deps-*.tgz \
      -C /usr/local/share/opencode1/opencode \
 && printf 'node_modules\npackage.json\npackage-lock.json\nbun.lock\n.gitignore\n' \
      >/usr/local/share/opencode1/opencode/.gitignore
COPY --chmod=0755 opencode1.sh /usr/local/bin/opencode1

COPY --chmod=0755 entrypoint.sh v2-backup.sh /usr/local/bin/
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
