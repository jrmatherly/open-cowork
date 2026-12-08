import {
  type AuthorizationAnswer,
  type EntityJson,
  isAuthorized,
  policyToJson,
} from "@cedar-policy/cedar-wasm/nodejs";
import type { Db } from "@open-cowork/core";
import { HttpError } from "../../http/errors.js";
import { liveGroups } from "../../identity/access.js";
import { CEDAR_ACTIONS } from "../cedar/actions.js";
import {
  COMPOSITE_TOOLS,
  compilePolicy,
  type Grant,
} from "../cedar/compile.js";
import { type ClientKind, clientIdFor } from "../tokens.js";

export type Annotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export type DryRunInput = {
  userId: string;
  clientKind: ClientKind;
  automationId?: string;
  /** null only for a name in COMPOSITE_TOOLS, which has no Backend parent. */
  backend: string | null;
  tool: string;
  annotations?: Annotations;
  action: "call" | "read";
  /** Default: the latest applied version; "draft" compiles the current grants. */
  version?: number | "draft";
};

export type DryRunResult = {
  decision: "allow" | "deny";
  policyIds: string[];
  groups: string[];
};

const SCOPES = ["mcp:read", "mcp:write"];
// The serverName ToolHive puts on every tool's MCP parent: the VirtualMCPServer's name.
const SERVER = "tools";

async function policyText(
  db: Db,
  version: DryRunInput["version"],
): Promise<string> {
  if (version === "draft") {
    const rows = await db.kysely
      .selectFrom("app.mcp_grants")
      .selectAll()
      .execute();
    return compilePolicy(
      rows.map((r) => ({
        id: r.id,
        subjectType: r.subject_type,
        subject: r.subject,
        backend: r.backend,
        tool: r.tool,
        effect: r.effect,
        actions: r.actions as Grant["actions"],
        conditions: (r.conditions ?? {}) as Grant["conditions"],
      })),
    ).text;
  }
  let q = db.kysely.selectFrom("app.mcp_policy_versions").select("cedar_text");
  q =
    version === undefined
      ? q.where("status", "=", "applied").orderBy("applied_at", "desc")
      : q.where("version", "=", version);
  const row = await q.executeTakeFirst();
  if (row !== undefined) return row.cedar_text;
  if (version !== undefined) throw new HttpError(404, "not_found");
  // Before the first publish vMCP runs the Git seed.
  return compilePolicy([]).text;
}

/** The policy set keyed by each statement's `@id`, as cedar-go reports them (cedar-wasm would say policy0…). */
function byId(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  text.split("\n").forEach((p, i) => {
    if (p.trim() === "") return;
    const id = /^@id\("((?:[^"\\]|\\.)*)"\)/.exec(p)?.[1];
    out[id === undefined ? `policy${i}` : JSON.parse(`"${id}"`)] = p;
  });
  return out;
}

/** ToolHive's `readToolPolicySet`: only policies whose action scope names read_tool. */
function readToolSubset(text: string): string {
  return text
    .split("\n")
    .filter((p) => {
      const parsed = policyToJson(p);
      if (parsed.type !== "success") return false;
      const a = parsed.json.action as {
        op: string;
        entity?: { id?: string };
        entities?: { id?: string }[];
      };
      const names = [a.entity, ...(a.entities ?? [])].map((e) => e?.id);
      return (
        (a.op === "==" || a.op === "in") && names.includes(CEDAR_ACTIONS.read)
      );
    })
    .join("\n");
}

/** Fills the MCP defaults for a call: an unhinted tool counts as a destructive write. */
function callHints(a: Annotations): Required<Annotations> {
  const readOnlyHint = a.readOnlyHint ?? false;
  return {
    readOnlyHint,
    destructiveHint: a.destructiveHint ?? !readOnlyHint,
    idempotentHint: a.idempotentHint ?? false,
    openWorldHint: a.openWorldHint ?? true,
  };
}

/**
 * Evaluates the stored Cedar against ToolHive's entity model: principal
 * `Client::"<sub>"` in its live `THVGroup`s with `claim_*` and `thv_*`
 * attributes; resource `Tool::"<backend>_<tool>"` under `MCP::"tools"` and
 * `Backend::"<backend>"`. `read` copies ToolHive's `authorizeToolRead`.
 */
export async function dryRunAsUser(
  db: Db,
  input: DryRunInput,
): Promise<DryRunResult> {
  const isComposite = (COMPOSITE_TOOLS as readonly string[]).includes(
    input.tool,
  );
  if ((input.backend === null) !== isComposite) {
    throw new HttpError(
      400,
      "invalid_input",
      "backend is null exactly for search_capabilities and execute_capability",
    );
  }
  const user = await db.kysely
    .selectFrom("app.users")
    .select(["email", "name"])
    .where("id", "=", input.userId)
    .executeTakeFirst();
  if (user === undefined) throw new HttpError(404, "not_found");
  const groups = [...(await liveGroups(db, input.userId))].sort();
  const text = await policyText(db, input.version);

  const clientId = clientIdFor({
    client_kind: input.clientKind,
    subject_ref: input.automationId ?? null,
    user_id: input.userId,
  });
  const claims = {
    claim_sub: input.userId,
    claim_email: user.email,
    claim_name: user.name ?? "",
    claim_client_id: clientId,
    claim_scope: SCOPES.join(" "),
    thv_client_id: clientId,
    thv_claim_source: "request",
  };
  const toolName =
    input.backend === null ? input.tool : `${input.backend}_${input.tool}`;
  const parents = [{ type: "MCP", id: SERVER }];
  if (input.backend !== null)
    parents.push({ type: "Backend", id: input.backend });

  const evaluate = (
    policies: string,
    action: string,
    hints: Annotations,
    operation: string,
  ): AuthorizationAnswer => {
    const entities: EntityJson[] = [
      {
        uid: { type: "Client", id: input.userId },
        attrs: { ...claims, thv_scopes: SCOPES },
        parents: groups.map((id) => ({ type: "THVGroup", id })),
      },
      {
        uid: { type: "Tool", id: toolName },
        attrs: { ...hints, name: toolName, operation, feature: "tool" },
        parents,
      },
    ];
    return isAuthorized({
      principal: { type: "Client", id: input.userId },
      action: { type: "Action", id: action },
      resource: { type: "Tool", id: toolName },
      context: claims,
      policies: { staticPolicies: byId(policies) },
      entities,
    });
  };
  const outcome = (a: AuthorizationAnswer) => {
    if (a.type !== "success") {
      throw new HttpError(500, "internal_error");
    }
    // Deny with reasons: a forbid matched. Deny without: no permit matched.
    const { decision, diagnostics } = a.response;
    return {
      allowed: decision === "allow",
      forbidden: decision === "deny" && diagnostics.reason.length > 0,
      reasons: diagnostics.reason,
    };
  };

  const given = input.annotations ?? {};
  if (input.action === "call") {
    const r = outcome(
      evaluate(text, CEDAR_ACTIONS.call, callHints(given), "call"),
    );
    return {
      decision: r.allowed ? "allow" : "deny",
      policyIds: [...r.reasons].sort(),
      groups,
    };
  }
  const call = outcome(evaluate(text, CEDAR_ACTIONS.call, given, "call"));
  const read = outcome(
    evaluate(readToolSubset(text), CEDAR_ACTIONS.read, given, "read"),
  );
  const listed =
    (call.allowed && !read.forbidden) || (read.allowed && !call.forbidden);
  return {
    decision: listed ? "allow" : "deny",
    policyIds: [...new Set([...call.reasons, ...read.reasons])].sort(),
    groups,
  };
}
