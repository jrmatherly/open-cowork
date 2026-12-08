# ToolHive smoke test

Checks what source alone cannot show about ToolHive's operator and vMCP, against open-cowork's real Cedar compiler, policy client and composite helper (P4 Task 14). It gates every ToolHive bump.

```sh
apps/server/test/toolhive-smoke/setup.sh 0.77.0
TOOLHIVE_VERSION=0.77.0 node --experimental-strip-types apps/server/test/toolhive-smoke/run.ts
kind delete cluster --name thv-smoke
```

`run.ts` prints one `ITEM=<name> PASS|FAIL` line per check and exits 1 if any fails. A failing `t-auto`, `action_names_negative`, `env_reaches_pod`, `operator_renders_composites`, `desktop_probe_replay` or `helper_down_hides_composites` blocks the ToolHive pin.
