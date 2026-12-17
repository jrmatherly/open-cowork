# ToolHive smoke test

Checks what source alone cannot show about ToolHive's operator and vMCP, against open-cowork's real Cedar compiler, policy client and composite helper (P4 Task 14). It gates every ToolHive bump.

```sh
apps/server/test/toolhive-smoke/setup.sh 0.80.0
TOOLHIVE_VERSION=0.80.0 node --experimental-strip-types apps/server/test/toolhive-smoke/run.ts
# The token-exchange spike (P4 Task 15), on the same cluster:
apps/server/test/toolhive-smoke/exchange/setup.sh
node --experimental-strip-types apps/server/test/toolhive-smoke/exchange/run.ts
kind delete cluster --name thv-smoke
```

`run.ts` prints one `ITEM=<name> PASS|FAIL` line per check and exits 1 if any fails. A failing `t-auto`, `action_names_negative`, `env_reaches_pod`, `operator_renders_composites`, `desktop_probe_replay`, `strict_probe_replay`, `helper_down_hides_composites`, `agent_index_through_vmcp`, `agent_read_exact_only`, `agent_index_not_shadowed`, `canary_reads_only_the_index` or `cedar_inprocess_parity` blocks the ToolHive pin.

`cedar_inprocess_parity` gives our own Cedar evaluator (`mcp/cedar/evaluate.ts`) the claims vMCP gets and compares the answers: the desktop's direct transfers never pass vMCP, so the server decides them itself. Automation tokens are left out because they cannot use those routes.

The stubs are read from the `smoke-stubs` ConfigMap, so a cluster built before a stub changed needs that ConfigMap re-created from the files and the stub Deployments restarted.

The exchange runner's results are recorded in `docs/decisions/2026-12-upstream-oauth-spike.md`.
