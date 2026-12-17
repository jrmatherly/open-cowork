import { type EntityJson, isAuthorized } from "@cedar-policy/cedar-wasm/nodejs";
import { HttpError } from "../../http/errors.js";
import type { IntrospectionActive } from "../introspect-route.js";

export type Annotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export type CedarPrincipal = {
  sub: string;
  email: string;
  name: string;
  clientId: string;
  scopes: string[];
  groups: string[];
};

export type CedarTarget = {
  /** null only for a name in COMPOSITE_TOOLS, which has no Backend parent. */
  backend: string | null;
  tool: string;
};

export type CedarAnswer = {
  allowed: boolean;
  /** Denied by a matching forbid, not for want of a permit. */
  forbidden: boolean;
  reasons: string[];
};

// The serverName ToolHive puts on every tool's MCP parent: the VirtualMCPServer's name.
const SERVER = "tools";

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

/** Fills the MCP defaults for a call: an unhinted tool counts as a destructive write. */
export function callHints(a: Annotations): Required<Annotations> {
  const readOnlyHint = a.readOnlyHint ?? false;
  return {
    readOnlyHint,
    destructiveHint: a.destructiveHint ?? !readOnlyHint,
    idempotentHint: a.idempotentHint ?? false,
    openWorldHint: a.openWorldHint ?? true,
  };
}

export const principalFromIntrospection = (
  a: IntrospectionActive,
): CedarPrincipal => ({
  sub: a.sub,
  email: a.email ?? "",
  name: a.name ?? "",
  clientId: a.client_id,
  scopes: a.scope.split(" "),
  groups: a.groups,
});

/**
 * Evaluates Cedar text against ToolHive's entity model: principal
 * `Client::"<sub>"` in its `THVGroup`s with `claim_*` and `thv_*` attributes;
 * resource `Tool::"<backend>_<tool>"` under `MCP::"tools"` and
 * `Backend::"<backend>"`.
 */
export function evaluateTool(
  policies: string,
  who: CedarPrincipal,
  target: CedarTarget,
  action: string,
  hints: Annotations,
  operation: "call" | "read",
): CedarAnswer {
  const claims = {
    claim_sub: who.sub,
    claim_email: who.email,
    claim_name: who.name,
    claim_client_id: who.clientId,
    claim_scope: who.scopes.join(" "),
    thv_client_id: who.clientId,
    thv_claim_source: "request",
  };
  const toolName =
    target.backend === null ? target.tool : `${target.backend}_${target.tool}`;
  const parents = [{ type: "MCP", id: SERVER }];
  if (target.backend !== null)
    parents.push({ type: "Backend", id: target.backend });
  const entities: EntityJson[] = [
    {
      uid: { type: "Client", id: who.sub },
      attrs: { ...claims, thv_scopes: who.scopes },
      parents: who.groups.map((id) => ({ type: "THVGroup", id })),
    },
    {
      uid: { type: "Tool", id: toolName },
      attrs: { ...hints, name: toolName, operation, feature: "tool" },
      parents,
    },
  ];
  const a = isAuthorized({
    principal: { type: "Client", id: who.sub },
    action: { type: "Action", id: action },
    resource: { type: "Tool", id: toolName },
    context: claims,
    policies: { staticPolicies: byId(policies) },
    entities,
  });
  if (a.type !== "success") throw new HttpError(500, "internal_error");
  const { decision, diagnostics } = a.response;
  return {
    allowed: decision === "allow",
    // Deny with reasons: a forbid matched. Deny without: no permit matched.
    forbidden: decision === "deny" && diagnostics.reason.length > 0,
    reasons: diagnostics.reason,
  };
}
