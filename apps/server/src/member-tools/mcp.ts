import { z } from "zod";
import { CATALOGUE_SUBJECT } from "../agents/catalogue.js";
import {
  deleteArtifactTool,
  publishArtifactTool,
  readArtifactTool,
} from "../artifacts/tools.js";
import type { ServerDeps } from "../deps.js";
import { HttpError } from "../http/errors.js";
import { accessOf } from "../identity/access.js";
import { parsed, type Reply, text, toolsRpc } from "../mcp/helper-rpc.js";
import { type ClientKind, findActiveMcpToken } from "../mcp/tokens.js";
import { notifyTool } from "../notifications/tool.js";

/** vMCP's `member-tools` backend: our own tools, each naming the client kinds that may call it. */

export const MEMBER_TOOLS_AUDIENCE = "urn:open-cowork:member-tools";

export type MemberToolCaller = {
  userId: string;
  kind: ClientKind;
  subjectRef: string | null;
  isAdmin: boolean;
};

export type MemberTool<I extends z.ZodType = z.ZodType> = {
  name: string;
  description: string;
  input: I;
  readOnly: boolean;
  clients: readonly [ClientKind, ...ClientKind[]];
  /** Refuses by throwing a non-500 `HttpError`, whose message the member sees. */
  run(
    deps: ServerDeps,
    caller: MemberToolCaller,
    args: z.infer<I>,
  ): Promise<string>;
};

export const MEMBER_TOOLS: readonly MemberTool[] = [
  notifyTool,
  publishArtifactTool,
  deleteArtifactTool,
  readArtifactTool,
];

/** The bearer's member when it is a live token of any kind; null otherwise. */
export async function memberToolCaller(
  deps: Pick<ServerDeps, "db" | "config" | "now">,
  bearer: string,
): Promise<MemberToolCaller | null> {
  const row = await findActiveMcpToken(deps.db, bearer, new Date(deps.now()));
  if (row === null) return null;
  const access = await accessOf(deps.db, deps.config, row.user_id);
  if (access?.isMember !== true) return null;
  return {
    userId: row.user_id,
    kind: row.client_kind,
    subjectRef: row.subject_ref,
    isAdmin: access.isAdmin,
  };
}

const SIGN_IN = "Sign in again to use your organization's tools.";
const CATALOGUE = "The tool catalogue lists tools but never calls them.";
const PLACE: Record<ClientKind, string> = {
  desktop: "the OpenWork desktop app",
  cli: "the OpenCode CLI",
  workspace: "your browser workspace",
  automation: "automations and personal agents",
  artifact: "live artifacts",
  "app-host": "app pages",
};
const onlyIn = (kinds: readonly ClientKind[]) => {
  const places = kinds.map((k) => PLACE[k]);
  const last = places.pop();
  return `This tool works only in ${places.length > 0 ? `${places.join(", ")} or ${last}` : last}.`;
};

async function callTool(
  deps: ServerDeps,
  bearer: string | undefined,
  tool: MemberTool,
  raw: unknown,
): Promise<object> {
  const caller =
    bearer === undefined ? null : await memberToolCaller(deps, bearer);
  if (caller === null) return text(SIGN_IN, true);
  // The catalogue's token reads tools/list through vMCP; it must never act for the member.
  if (
    caller.kind === "automation" &&
    caller.subjectRef?.startsWith(CATALOGUE_SUBJECT)
  )
    return text(CATALOGUE, true);
  if (!tool.clients.includes(caller.kind))
    return text(onlyIn(tool.clients), true);
  const args = parsed(raw);
  if (!args.ok) return text("The arguments are not valid JSON.", true);
  const input = tool.input.safeParse(args.value ?? {});
  if (!input.success) return text(z.prettifyError(input.error), true);
  try {
    return text(await tool.run(deps, caller, input.data));
  } catch (e) {
    // A plain 500 has no text for the model; the internal app logs it.
    if (e instanceof HttpError && e.status !== 500)
      return text(e.message || e.code, true);
    throw e;
  }
}

/** The stateless JSON-RPC at `/mcp/member-tools`. */
export function memberToolsRpc(
  deps: ServerDeps,
  bearer: string | undefined,
  body: unknown,
  tools: readonly MemberTool[] = MEMBER_TOOLS,
): Promise<Reply> {
  const listed = tools.map((t) => {
    const { $schema: _, ...inputSchema } = z.toJSONSchema(t.input, {
      io: "input",
    });
    return {
      name: t.name,
      description: t.description,
      inputSchema,
      annotations: { readOnlyHint: t.readOnly },
    };
  });
  return toolsRpc("open-cowork-member-tools", listed, body, (name, args) =>
    // biome-ignore lint/style/noNonNullAssertion: toolsRpc passes only a listed name.
    callTool(deps, bearer, tools.find((t) => t.name === name)!, args),
  );
}
