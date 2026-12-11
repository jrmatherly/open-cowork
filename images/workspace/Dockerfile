FROM docker.io/library/node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c AS base

# A separate stage, so the downloaded tarball never lands in a layer of the final image.
FROM base AS opencode
ARG OPENCODE_VERSION=1.18.33
ADD --checksum=sha256:440ca65423e99505cf285f8660684503cc54f6f9e6b64cfcd11bf412369be6d5 \
    "https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/opencode-linux-x64-baseline.tar.gz" /tmp/opencode.tar.gz
RUN tar -xzf /tmp/opencode.tar.gz -C /tmp opencode

FROM base
ARG OPENWORK_SERVER_VERSION=0.18.76

# git: OpenCode snapshots and members' own repos; ca-certificates: TLS to the org gateway;
# tini: PID 1 that reaps the agent's orphaned background processes in a long-lived workspace.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git tini \
 && rm -rf /var/lib/apt/lists/*

RUN npm install -g "openwork-server@${OPENWORK_SERVER_VERSION}" \
 && npm cache clean --force

COPY --from=opencode --chmod=0755 /tmp/opencode /usr/local/bin/opencode

COPY --chmod=0755 entrypoint.sh /usr/local/bin/entrypoint.sh
COPY THIRD_PARTY_NOTICES /usr/share/licenses/open-cowork-workspace/THIRD_PARTY_NOTICES

# AUTO_UPGRADE=0 keeps OpenCode v1, the only engine that gets the full env (TOKEN, COWORK_MCP_TOKEN).
# The two DISABLE flags keep prompts off hosted OpenWork inference, outside the org's models and budgets.
ENV HOME=/data \
    OPENWORK_OPENCODE_BIN=/usr/local/bin/opencode \
    OPENWORK_NO_UPDATE_CHECK=1 \
    OPENWORK_ENGINE_AUTO_UPGRADE=0 \
    OPENWORK_DISABLE_FREE_INFERENCE=1 \
    OPENWORK_DISABLE_HOSTED_MODELS=1

USER 1000:1000
EXPOSE 8787
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
