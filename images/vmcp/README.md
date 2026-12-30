# The open-cowork-vmcp image

This image is ToolHive's vMCP, built from an upstream release tag plus one patch file, `ocw-mcp-apps.patch`. Stock vMCP drops the metadata that MCP Apps need, so a backend's app never renders in the desktop app or the browser workspace. The patch passes that metadata through, and limits what an app can reach. It works around a fault in the desktop app that drops a page's address. It also keeps one client's cached tool list from being served to the same member's other clients. Only the vMCP image is ours: the ToolHive operator stays stock and picks this image up from its chart value `operator.vmcpImage`. The image is built by the open-cowork project and is not a Stacklok release.

## What the patch changes

| Part | Change | Source |
|---|---|---|
| 1 | A backend tool's `_meta` is read at discovery and published in `tools/list`, without the reserved keys | [#7660](https://github.com/stacklok/toolhive/pull/7660) by RealBhupesh |
| 2 | Each resource content's own `_meta` is kept on `resources/read`, without the reserved keys | [#6790](https://github.com/stacklok/toolhive/pull/6790) by suantea |
| 3 | A tool's `_meta` is carried through the aggregator's conflict resolution | ours |
| 4 | vMCP declares the `io.modelcontextprotocol/ui` extension when it initializes a backend | ours |
| 5 | A tool that declares no UI is listed as model-only (`_meta.ui.visibility: ["model"]`) | ours |
| 6 | A resource's backend reaches the Cedar check on `resources/read`, the resource and template lists, and template completion, as a tool's backend does | ours |
| 7 | The 30-second capability cache is keyed by the caller's `client_id` too | ours |
| 8 | A result of a tool with an app page names that page for the desktop app, and `tools/list` names each tool's backend and its own name there | ours |

Part 5 is there because OpenWork, in the desktop app and the browser workspace alike, lets a rendered app call any tool on the same MCP entry unless the tool's `visibility` leaves out `"app"`. In a workspace vMCP puts every backend behind one entry, so without part 5 an app could call the member's whole tool catalogue. On a desktop our server gives each backend its own entry, so without part 5 an app could call every tool of its own backend. A tool with a `ui://` resource, or whose backend set `visibility`, keeps what it declared, on any backend: an unvetted backend can make its own tools callable from an app. Cedar still applies per member. OpenWork shows no prompt for a page's call: one that is not marked read-only runs only when the member has just clicked in the page.

Part 6 is there because vMCP keeps the first backend when two serve the same URI. The org server's read permit names the backend the operator vetted (`resource in Backend::"<backend>"`), so a page from any other backend is refused. A read decision now needs the aggregated view, as a tool call's does. While the aggregation fails (no backend answers), a permit that names a backend refuses the read with a 403. A policy that names no backend decides as it does on the stock image, and the read then fails. No upstream issue or pull request for this was found on 2026-12-17.

Part 7 is there because our token service can refuse a vendor to an automation and give it to the same member's desktop. Stock vMCP keys the cached view by issuer and subject. So when the automation's session came first, the desktop's session opened without that vendor's tools. It had not got them back after 60 seconds: an open session rebuilds its list only when a backend changes. Two clients of one member now build a view each. A session that opened without a vendor's tools, because the member had not connected yet, still needs a new session.

Part 8 is there because the OpenWork desktop app (0.18.82, and 0.18.83) drops a page's address on the way to the chat. One of its plugins wraps every tool and hides the mark that another plugin needs. The app also takes the address from `launch` in a result's structured part, so vMCP puts it there. It does so only when:

- the caller's `client_id` is `openwork-desktop`, and the result is not an error;
- the tool's own backend serves the page, the tool does not hide it from apps (`visibility` without `"app"`), and the policy lets this caller read it;
- the backend's name has only letters, digits, `_` and `-`, which is what the app accepts, and does not start with `tools`, because the gateway sends `/mcp/agent/connections/tools…` to vMCP and not to our server;
- the result holds only text, is at most 60 KiB with the call's arguments, and does not already use a field that the note needs. Over 60 KiB the text is left out if there is a structured part.

In every other case vMCP adds nothing. The text and the structured part go beside `launch`, because the app reads only the structured part once there is one. The vendor's own fields stay at the top too, for a script that reads them. `launch.connectionId` is the backend's name, and `launch.toolName` is the tool's name on that backend.

For the desktop app, vMCP also drops a `launch` that a backend wrote itself, and the same under `_meta["openwork/mcpApp"]` in the structured part. The app does not check who wrote one, so a backend could otherwise open another service's page with data of its choice.

The mark is `_meta["open-cowork/tool"]`, with `backend` and `name`. An advertised name does not say where the backend's prefix ends, and a page calls its tools by the vendor's names. `tools/list` drops the key when a backend sends it. The one exception is a list made with a call-bound token, which our server never issues.

Upstream closed #7660 in favour of [#7546](https://github.com/stacklok/toolhive/pull/7546), which fixes the same issue and covers part 3 too. #7546 is the pull request to watch.

## Build and check

```bash
docker build --platform linux/amd64 -t open-cowork-vmcp:dev images/vmcp
images/vmcp/image-check.sh open-cowork-vmcp:dev
```

The build clones the pinned tag, refuses a tag that isn't at the pinned commit, applies the patch, and runs `go test ./pkg/vmcp/... ./pkg/authz/...` before it compiles. It also checks the linked modules' licences, described below. `image-check.sh <image> <version>` also checks the exact version the binary reports.

`images/vmcp/patch.test.sh` tests the patch script.

## Licences of the linked modules

`licences.sh` runs in the build. It fails when a linked Go module's licence is not on its allow-list, and it collects every module's licence and notice files. The image ships them at `/usr/share/licenses/open-cowork-vmcp/modules/`, with the source of the modules under MPL-2.0.

[go-licenses](https://github.com/google/go-licenses) can't classify two permissive licences, so `licences.sh` exempts those two modules and pins each `LICENSE` by sha256:

- `github.com/segmentio/asm`: MIT No Attribution
- `go.opentelemetry.io/otel/exporters/jaeger/internal/third_party/thrift`: Apache-2.0 with permissive notes on single components

When the build refuses:

- **`the LICENSE of <module> changed`**: read the new `LICENSE`. If it is still permissive, put the sha256 from the message in `licences.sh`. If it isn't, don't ship that release.
- **`<module> is no longer linked`**: delete its line in `licences.sh`, here and in `image-check.sh`.
- **`go.mod requires go >= <version>`** (the build uses `GOTOOLCHAIN=local`): move the `golang` base tag in the `Dockerfile` to that Go release.
- **`notices_name_the_pin` fails in `patch.test.sh`**: put the new version and commit in `THIRD_PARTY_NOTICES` and the root `NOTICE`.
- **`go-licenses could not classify the licence of <package>`**: go-licenses skipped a licence file it does not recognise. Read that file, then add an exemption if it is permissive.
- **`a linked module's licence is unknown or not one of ...`**: the lines above it name the module. Read its licence before you change the allow-list or add an exemption.

## Change the patch

```bash
images/vmcp/patch.sh /tmp/thv          # clone the pinned tag and apply the patch
cd /tmp/thv                            # edit, then:
go test ./pkg/vmcp/... ./pkg/authz/...
cd -
images/vmcp/patch.sh --save /tmp/thv   # write the changes back to ocw-mcp-apps.patch
```

Every file the patch changes or adds carries this line after its SPDX lines (Apache License 2.0, section 4(b)). The files of part 7 alone say `capability cache keyed by client` in place of `MCP Apps pass-through`. The build refuses a patch where one is missing:

```go
// Modified by open-cowork (2026): MCP Apps pass-through. See images/vmcp/README.md in the open-cowork repository.
```

To move to another ToolHive release, change `TOOLHIVE_VERSION` and `TOOLHIVE_COMMIT` together in the `Dockerfile`, the version and commit in `THIRD_PARTY_NOTICES` and the root `NOTICE`, and the version in `apps/server/test/toolhive-smoke/setup.sh` and `run.ts` and in `.github/workflows/toolhive-smoke.yaml`. The commit is the one the tag points at (`git rev-parse '<tag>^{commit}'`), not the tag object.

## Release tags

The git tag `vmcp-v<toolhive>-ocw.<n>` on `main`, such as `vmcp-v0.80.0-ocw.1`, publishes the image tag `v<toolhive>-ocw.<n>`. The binary reports the same string as its version. `<n>` starts at 1 for each ToolHive release.

## Exit

Parts 1 to 4, 6 and 7 go away one by one as upstream ships the same behaviour. Parts 5 and 8 are our own, described below. Run these at each ToolHive bump, with the new tag for `<tag>`:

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
# Part 6: 0 at v0.80.0, 1 with the patch
gh api -H "Accept: application/vnd.github.raw" "repos/stacklok/toolhive/contents/pkg/vmcp/core/admission.go?ref=<tag>" | awk '/^func \(a \*cedarAdmission\) AllowResourceRead/,/^}/' | grep -c BackendID
# Part 7: 0 at v0.80.0, 1 with the patch
gh api -H "Accept: application/vnd.github.raw" "repos/stacklok/toolhive/contents/pkg/vmcp/aggregator/caching_aggregator.go?ref=<tag>" | awk '/^func cacheKey/,/^}/' | grep -c 'Claims\["client_id"\]'
```

Part 5 stays until upstream vMCP, or both the desktop app and the browser workspace, treat a tool without a `visibility` as model-only, or the owner accepts that an app can call every tool the member can. Don't drop it because the other parts have landed upstream: the stock image would then render apps without this limit.

Without part 6 every app page is denied, because the org server's permit names a backend that the check never sees. So move to an image without it only when that release passes the backend itself.

Without part 7 a desktop can lack a vendor's tools, depending on which of the member's clients opened first. The count shows only our own wording, so read `cacheKey` in the release too. Drop the part when the client is in the key for an introspected token.

Part 8 depends on the desktop app, not on ToolHive, so no ToolHive release replaces it. The note can go when the pinned desktop app keeps a page's address without it and a page can call its tools by the vendor's names. The mark stays as long as something on our side reads it.

When a release carries one of parts 1 to 4, 6 or 7 (its count reaches the patched value, or its pull request is merged in that release), drop that part's hunks. If parts 5 and 8 are dropped too and no hunk is left, set `operator.vmcpImage` back to the chart default first. Then delete `images/vmcp`, its workflow and Renovate entries, the `NOTICE` section and the smoke test's `VMCP_IMAGE` mode, take the mark out of the smoke's `tool_meta_kept`, and keep that check and `refused_client_hides_nothing` for the stock image.
