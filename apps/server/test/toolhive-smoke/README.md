# ToolHive smoke test

Checks what source alone cannot show about ToolHive's operator and vMCP, against open-cowork's real Cedar compiler, policy client and composite helper (P4 Task 14). It gates every ToolHive bump.

```sh
apps/server/test/toolhive-smoke/setup.sh
node --experimental-strip-types apps/server/test/toolhive-smoke/run.ts
# The token-exchange spike (P4 Task 15), on the same cluster:
apps/server/test/toolhive-smoke/exchange/setup.sh
node --experimental-strip-types apps/server/test/toolhive-smoke/exchange/run.ts
kind delete cluster --name thv-smoke
```

To test another ToolHive release, pass it to `setup.sh` and set `TOOLHIVE_VERSION` for `run.ts`.

`run.ts` prints one `ITEM=<name> PASS|FAIL` line per check and exits 1 if any fails. A failing `t-auto`, `artifact_reads_only`, `action_names_negative`, `env_reaches_pod`, `operator_renders_composites`, `desktop_probe_replay`, `strict_probe_replay`, `helper_down_hides_composites`, `agent_index_through_vmcp`, `agent_read_exact_only`, `agent_index_not_shadowed`, `canary_reads_only_the_index` or `cedar_inprocess_parity` blocks the ToolHive pin.

## Patched or stock vMCP

`VMCP_IMAGE` selects the vMCP. Set it to a local image tag to test the patched one from `images/vmcp`, and leave it unset for the stock one the operator chart names. Set it the same way for `setup.sh`, `run.ts` and `exchange/run.ts`, and start each mode on a fresh cluster.

```sh
docker build --platform linux/amd64 -t ocw-vmcp:smoke images/vmcp   # linux/arm64 on an arm64 Mac
export VMCP_IMAGE=ocw-vmcp:smoke
apps/server/test/toolhive-smoke/setup.sh
node --experimental-strip-types apps/server/test/toolhive-smoke/run.ts
```

`setup.sh` loads the image into kind, passes it to the operator as `operator.vmcpImage`, and stops if the vMCP container runs another image. The first line `run.ts` prints is `MODE patched` or `MODE stock`.

- **Stock only:** `tool_meta_dropped`. The MCP Apps checks print `SKIP apps: stock vMCP`.
- **Patched only:** `tool_meta_kept`, `plain_tool_model_only`, `apps_gated_tool_listed`, `apps_extension_declared`, `page_launch_for_desktop_only`, `page_launch_needs_the_permit`, `a_page_credential_reads_only_the_index`, `apps_item_meta_kept`, `apps_ui_read_exact_only`, `apps_ui_read_not_for_automations` and `apps_ui_shadow`. In `exchange/run.ts`, `refused_client_hides_nothing`: an automation opens first and the token service refuses it a vendor, and the same member's desktop still gets the vendor's tool.
- **Both:** every other check.

The patched-only checks do not block a ToolHive pin on their own. The pin-blocking checks above must pass in both modes.

The app checks add one permit per probed page for the test user `u-other`. Its reads show that vMCP routes the page to the named backend, so a 403 for `u-allow` under the same policy comes from the compiled permit. `apps_ui_shadow` prints a `RECORD` line with what answered while `0-apps-decoy` served the vetted page's URI, and after it was deleted.

## Private skills

`exchange/member-server.mjs` runs the real built server behind the helper entry, with its skill service and an in-memory database. `setup.sh` mounts the checkout's `node_modules`, `packages` and `apps/server` into the node for it, read-only. Run both setup scripts from the repo root, and on macOS keep the checkout where Docker may read it. After a change to the server, build it and restart the `smoke-helper` Deployment in `xchg`.

vMCP exchanges the caller's token for the helper, and the stub token service echoes it. `exchange/run.ts` then checks, in both modes:

| Check                               | What must hold                                                                                                                   |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `private_skill_open_session`        | A private skill saved after the session opened is in the owner's index, list, search, `get_skill` and native read                |
| `org_skill_open_session`            | The same for the index and native read of an organization skill                                                                  |
| `private_skill_owner_only`          | Another member gets none of these, and a real id answers like an unknown one                                                     |
| `private_skill_not_shared_by_cache` | Within vMCP's 30 s view cache, two members each get only their own, and one member's automation gets neither                     |
| `automation_sees_no_private_name`   | An automation learns nothing of its member's skill, whether it or the desktop reads first, and the desktop still gets everything |
| `canary_with_exchange`              | The canary's token is exchanged too, and it still reads the organization's list alone                                            |

`all_backends_fail` and `composites_beside_exchange_backends` also fail when the helper's exchange takes the composite tools away.

In the workflow, pull requests and pushes run both modes; a manual run with the `vmcp` input runs only the mode it names.

## Notes

`cedar_inprocess_parity` gives our own Cedar evaluator (`mcp/cedar/evaluate.ts`) the claims vMCP gets and compares the answers: the desktop's direct transfers never pass vMCP, so the server decides them itself. Automation tokens are left out because they cannot use those routes.

The stubs are read from the `smoke-stubs` ConfigMap, so a cluster built before a stub changed needs that ConfigMap re-created from the files and the stub Deployments restarted.

The exchange runner's results are recorded in `docs/decisions/2026-12-upstream-oauth-spike.md`.
