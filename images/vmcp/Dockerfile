# vMCP from an upstream ToolHive tag plus ocw-mcp-apps.patch. See README.md.
# Build: docker build --platform linux/amd64 -t open-cowork-vmcp:dev images/vmcp
ARG TOOLHIVE_VERSION=v0.80.0
ARG TOOLHIVE_COMMIT=66e87580bdb6f09567284c303f450b1ac643016f

FROM --platform=$BUILDPLATFORM docker.io/library/golang:1.27-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS build
# local: a ToolHive release that needs a newer Go fails here instead of downloading an unpinned toolchain.
ENV GOTOOLCHAIN=local CGO_ENABLED=0
# The Go build cache is about 5 GB, so it sits in a cache mount and not in every rebuilt layer.
RUN --mount=type=cache,id=ocw-vmcp-go,target=/root/.cache/go-build go install github.com/google/go-licenses/v2@v2.0.1
ARG TOOLHIVE_VERSION
ARG TOOLHIVE_COMMIT
COPY ocw-mcp-apps.patch patch.sh /ocw/
RUN /ocw/patch.sh /src
WORKDIR /src
COPY licences.sh /ocw/
ARG TARGETARCH
# The binary redistributes every module it links, so their notices ship with it.
RUN --mount=type=cache,id=ocw-vmcp-go,target=/root/.cache/go-build GOOS=linux GOARCH=${TARGETARCH} /ocw/licences.sh /out/licenses/modules
# Native platform on purpose, so the tests also run on an arm64 machine.
RUN --mount=type=cache,id=ocw-vmcp-go,target=/root/.cache/go-build go test ./pkg/vmcp/... ./pkg/authz/...
ARG VMCP_VERSION=${TOOLHIVE_VERSION}-ocw.dev
RUN --mount=type=cache,id=ocw-vmcp-go,target=/root/.cache/go-build GOOS=linux GOARCH=${TARGETARCH} go build -trimpath \
  -ldflags "-s -w -X github.com/stacklok/toolhive/pkg/versions.Version=${VMCP_VERSION} -X github.com/stacklok/toolhive/pkg/versions.Commit=${TOOLHIVE_COMMIT}" \
  -o /out/vmcp ./cmd/vmcp

FROM cgr.dev/chainguard/static:latest@sha256:9616212efb30553fb3426d2ce6dc82ff0c0199b209052683a76401331b654b80
COPY --from=build /src/LICENSE /usr/share/licenses/open-cowork-vmcp/LICENSE
COPY THIRD_PARTY_NOTICES /usr/share/licenses/open-cowork-vmcp/THIRD_PARTY_NOTICES
COPY --from=build /out/licenses/modules /usr/share/licenses/open-cowork-vmcp/modules
COPY --from=build /usr/local/go/LICENSE /usr/share/licenses/open-cowork-vmcp/go/LICENSE
COPY --from=build /out/vmcp /ko-app/vmcp
USER 1000:1000
ENTRYPOINT ["/ko-app/vmcp"]
