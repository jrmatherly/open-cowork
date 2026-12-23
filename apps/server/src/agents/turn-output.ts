export type TurnPart =
  | { type: "text"; text: string }
  | {
      type: "tool";
      id: string;
      name: string;
      status: string | null;
      title?: string;
      input: string | null;
      output: string | null;
      error: string | null;
      truncated: boolean;
    };
/** A completed tool call, with its input as the engine recorded it (unvalidated). */
export type ToolCall = { id: string; tool: string; input: unknown };
export type TurnOutput = {
  reply: string | null;
  parts: TurnPart[];
  calls: ToolCall[];
  error: string | null;
  errorType: string | null;
  /** The provider's HTTP status. */
  errorStatus: number | null;
};

// Bounds from the client's transcript part schema (packages/contract automations.ts).
const TEXT_MAX = 20_000;
const SUMMARY_MAX = 2_000;
const PARTS_MAX = 200;
const REPLY_MAX = 100_000;
const ERROR_MAX = 500;

// PostgreSQL refuses U+0000 in text and jsonb, and lone surrogates in jsonb; applied after each cut, which can split a pair.
export const storable = (s: string) =>
  s.replaceAll("\u0000", "").toWellFormed();

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The pod log of `opencode run --format json`. Never throws; a line that is not a JSON object is skipped. */
export function parseTurnOutput(log: string): TurnOutput {
  const parts: TurnPart[] = [];
  const texts: string[] = [];
  const calls = new Map<string, ToolCall>();
  let error: string | null = null;
  let errorType: string | null = null;
  let errorStatus: number | null = null;

  for (const line of log.split("\n")) {
    try {
      const event: unknown = JSON.parse(line);
      if (!isRecord(event)) continue;
      const part = event.part;
      if (
        event.type === "text" &&
        isRecord(part) &&
        typeof part.text === "string"
      ) {
        texts.push(part.text);
        parts.push({
          type: "text",
          text: storable(part.text.slice(0, TEXT_MAX)),
        });
      } else if (event.type === "tool_use" && isRecord(part)) {
        const tool = toolPart(part);
        if (!tool) continue;
        const at = parts.findIndex(
          (p) => p.type === "tool" && p.id === tool.part.id,
        );
        if (at === -1) parts.push(tool.part);
        else parts[at] = tool.part;
        if (tool.call) calls.set(tool.part.id, tool.call);
        else calls.delete(tool.part.id);
      } else if (
        event.type === "error" &&
        isRecord(event.error) &&
        typeof event.error.message === "string"
      ) {
        error = storable(event.error.message.slice(0, ERROR_MAX));
        errorType =
          typeof event.error.type === "string" ? event.error.type : null;
        errorStatus =
          typeof event.error.status === "number" ? event.error.status : null;
      }
    } catch {
      // Not JSON: stderr, or a line the log tail cut in half.
    }
  }

  return {
    reply: texts.length
      ? storable(texts.join("\n\n").slice(0, REPLY_MAX))
      : null,
    parts: parts.slice(-PARTS_MAX),
    calls: [...calls.values()],
    error,
    errorType,
    errorStatus,
  };
}

function toolPart(
  part: Record<string, unknown>,
): { part: TurnPart & { type: "tool" }; call: ToolCall | null } | null {
  if (typeof part.id !== "string" || typeof part.tool !== "string") return null;
  const state = isRecord(part.state) ? part.state : {};
  let truncated = false;
  const cut = (v: unknown, max: number): string | null => {
    if (typeof v !== "string") return null;
    if (v.length > max) truncated = true;
    return storable(v.slice(0, max));
  };
  const id = cut(part.id, 240) as string;
  const name = cut(part.tool, 240) as string;
  const status = cut(state.status, 60);
  const title = cut(state.title, 240);
  const input = cut(
    state.input === undefined ? undefined : JSON.stringify(state.input),
    SUMMARY_MAX,
  );
  const output = cut(state.output, SUMMARY_MAX);
  const error = cut(state.error, SUMMARY_MAX);
  return {
    part: {
      type: "tool",
      id,
      name,
      status,
      ...(title === null ? {} : { title }),
      input,
      output,
      error,
      truncated,
    },
    call:
      state.status === "completed"
        ? {
            id: storable(part.id),
            tool: storable(part.tool),
            input: state.input,
          }
        : null,
  };
}
