# The open-cowork-vmcp image

This image is ToolHive's vMCP, built from an upstream release tag plus one patch file, `ocw-mcp-apps.patch`. Stock vMCP drops the metadata that MCP Apps need, so a backend's app never renders in the desktop. The patch passes that metadata through. Only the vMCP image is ours: the ToolHive operator stays stock and picks this image up from its chart value `operator.vmcpImage`. The image is built by the open-cowork project and is not a Stacklok release.

## What the patch changes

| Part | Change | Source |
|---|---|---|
| 1 | A backend tool's `_meta` is read at discovery and published in `tools/list`, without the reserved keys | [#7660](https://github.com/stacklok/toolhive/pull/7660) by RealBhupesh |
| 2 | Each resource content's own `_meta` is kept on `resources/read`, without the reserved keys | [#6790](https://github.com/stacklok/toolhive/pull/6790) by suantea |
| 3 | A tool's `_meta` is carried through the aggregator's conflict resolution | ours |
| 4 | vMCP declares the `io.modelcontextprotocol/ui` extension when it initializes a backend | ours |
| 5 | A tool that declares no UI is listed as model-only (`_meta.ui.visibility: ["model"]`) | ours |

Part 5 is there because the desktop lets a rendered app call any tool on the same MCP entry unless the tool's `visibility` leaves out `"app"`. vMCP puts every backend behind one entry, so without part 5 an app could call the member's whole tool catalogue. A tool with a `ui://` resource, or whose backend set `visibility`, keeps what it declared.

Upstream closed #7660 in favour of [#7546](https://github.com/stacklok/toolhive/pull/7546), which fixes the same issue and covers part 3 too. #7546 is the pull request to watch.

## Build and check

```bash
docker build --platform linux/amd64 -t open-cowork-vmcp:dev images/vmcp
images/vmcp/image-check.sh open-cowork-vmcp:dev
```

The build clones the pinned tag, refuses a tag that isn't at the pinned commit, applies the patch, and runs `go test ./pkg/vmcp/...` before it compiles. It also checks the linked modules' licences, described below. `image-check.sh <image> <version>` also checks the exact version the binary reports.

`images/vmcp/patch.test.sh` tests the patch script.

## Licences of the linked modules

`licences.sh` runs in the build. It fails when a linked Go module's licence is not on its allow-list, and it collects every module's licence and notice files. The image ships them at `/usr/share/licenses/open-cowork-vmcp/modules/`, with the source of the modules under MPL-2.0.

[go-licenses](https://github.com/google/go-licenses) can't classify two permissive licences, so `licences.sh` exempts those two modules and pins each `LICENSE` by sha256:

- `github.com/segmentio/asm`: MIT No Attribution
- `go.opentelemetry.io/otel/exporters/jaeger/internal/third_party/thrift`: Apache-2.0 with permissive notes on single components

When the build refuses:

- **`the LICENSE of <module> changed`**: read the new `LICENSE`. If it is still permissive, put the sha256 from the message in `licences.sh`. If it isn't, don't ship that release.
- **`<module> is no longer linked`**: delete its line in `licences.sh`, here and in `image-check.sh`.
- **`go-licenses could not classify the licence of <package>`**: go-licenses skipped a licence file it does not recognise. Read that file, then add an exemption if it is permissive.
- **`a linked module's licence is unknown or not one of ...`**: the lines above it name the module. Read its licence before you change the allow-list or add an exemption.

## Change the patch

```bash
images/vmcp/patch.sh /tmp/thv          # clone the pinned tag and apply the patch
cd /tmp/thv                            # edit, then:
go test ./pkg/vmcp/...
cd -
images/vmcp/patch.sh --save /tmp/thv   # write the changes back to ocw-mcp-apps.patch
```

Every file the patch changes or adds carries this line after its SPDX lines (Apache License 2.0, section 4(b)). The build refuses a patch where one is missing:

```go
// Modified by open-cowork (2026): MCP Apps pass-through. See images/vmcp/README.md in the open-cowork repository.
```

To move to another ToolHive release, change `TOOLHIVE_VERSION` and `TOOLHIVE_COMMIT` together in the `Dockerfile`, and the version and commit in `THIRD_PARTY_NOTICES` and the root `NOTICE`. The commit is the one the tag points at (`git rev-parse '<tag>^{commit}'`), not the tag object.

## Release tags

The git tag `vmcp-v<toolhive>-ocw.<n>` on `main`, such as `vmcp-v0.80.0-ocw.1`, publishes the image tag `v<toolhive>-ocw.<n>`. The binary reports the same string as its version. `<n>` starts at 1 for each ToolHive release.

## Exit

Parts 1 to 4 go away one by one as upstream ships the same behaviour. Part 5 is our own policy, described below. Run these at each ToolHive bump, with the new tag for `<tag>`:

```bash
gh pr view 7546 -R stacklok/toolhive --json state,mergedAt      # parts 1 and 3; open on 2026-12-17
gh issue view 7547 -R stacklok/toolhive --json state            # parts 1 and 3; open on 2026-12-17
gh issue view 6190 -R stacklok/toolhive --json state            # part 2; open on 2026-12-17
# Parts 1 and 2: 0 at v0.80.0, 2 with the patch
gh api -H "Accept: application/vnd.github.raw" "repos/stacklok/toolhive/contents/pkg/vmcp/types.go?ref=<tag>" | awk '/^type (Tool|ResourceContent) struct/,/^}/' | grep -c '^\s*Meta '
# Part 3: 0 at v0.80.0, 1 with the patch
gh api -H "Accept: application/vnd.github.raw" "repos/stacklok/toolhive/contents/pkg/vmcp/aggregator/aggregator.go?ref=<tag>" | awk '/^type ResolvedTool struct/,/^}/' | grep -c '^\s*Meta '
# Part 4: 0 at v0.80.0, 1 with the patch
gh api -H "Accept: application/vnd.github.raw" "repos/stacklok/toolhive/contents/pkg/vmcp/client/client.go?ref=<tag>" | grep -c Extensions
```

Part 5 stays until upstream vMCP or the desktop treats a tool without a `visibility` as model-only, or the owner accepts that an app can call every tool the member can. Don't drop it because parts 1 to 4 have landed upstream: the stock image would then render apps without this limit.

When a release carries one of parts 1 to 4 (its count reaches the patched value, or its pull request is merged in that release), drop that part's hunks. With no hunk left, set `operator.vmcpImage` back to the chart default first. Then delete `images/vmcp`, its workflow and Renovate entries, the `NOTICE` section and the smoke test's `VMCP_IMAGE` mode, and keep the smoke's `tool_meta_kept` as the check on the stock image.
