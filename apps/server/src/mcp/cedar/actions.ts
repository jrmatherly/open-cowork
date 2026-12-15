/** The one place the Cedar action names live. ToolHive evaluates exactly these (v0.77.0 `read_tool.go`, `core.go`). */
export const CEDAR_ACTIONS = {
  call: "call_tool",
  read: "read_tool",
  readResource: "read_resource",
} as const;
