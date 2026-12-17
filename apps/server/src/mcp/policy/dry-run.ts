import { policyToJson } from "@cedar-policy/cedar-wasm/nodejs";
import type { Db } from "@open-cowork/core";
import { HttpError } from "../../http/errors.js";
import { liveGroups } from "../../identity/access.js";
import { CEDAR_ACTIONS } from "../cedar/actions.js";
import { COMPOSITE_TOOLS, compilePolicy } from "../cedar/compile.js";
import {
  type Annotations,
  type CedarPrincipal,
  callHints,
  evaluateTool,
} from "../cedar/evaluate.js";
import { type ClientKind, clientIdFor } from "../tokens.js";
import { appliedCedar, grantableBackends, grantFromRow } from "./versions.js";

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

async function policyText(
  db: Db,
  version: DryRunInput["version"],
): Promise<string> {
  if (version === "draft") {
    const [rows, backends] = await Promise.all([
      db.kysely.selectFrom("app.mcp_grants").selectAll().execute(),
      grantableBackends(db),
    ]);
    return compilePolicy(rows.map(grantFromRow), [...backends]).text;
  }
  if (version === undefined) return appliedCedar(db);
  const row = await db.kysely
    .selectFrom("app.mcp_policy_versions")
    .select("cedar_text")
    .where("version", "=", version)
    .executeTakeFirst();
  if (row === undefined) throw new HttpError(404, "not_found");
  return row.cedar_text;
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

/**
 * Evaluates the stored Cedar for a member with their live groups. `read`
 * copies ToolHive's `authorizeToolRead`.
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
      `backend is null exactly for ${COMPOSITE_TOOLS.join(", ")}`,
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

  const who: CedarPrincipal = {
    sub: input.userId,
    email: user.email,
    name: user.name ?? "",
    clientId: clientIdFor({
      client_kind: input.clientKind,
      subject_ref: input.automationId ?? null,
      user_id: input.userId,
    }),
    scopes: SCOPES,
    groups,
  };
  const given = input.annotations ?? {};
  if (input.action === "call") {
    const r = evaluateTool(
      text,
      who,
      input,
      CEDAR_ACTIONS.call,
      callHints(given),
      "call",
    );
    return {
      decision: r.allowed ? "allow" : "deny",
      policyIds: [...r.reasons].sort(),
      groups,
    };
  }
  const call = evaluateTool(
    text,
    who,
    input,
    CEDAR_ACTIONS.call,
    given,
    "call",
  );
  const read = evaluateTool(
    readToolSubset(text),
    who,
    input,
    CEDAR_ACTIONS.read,
    given,
    "read",
  );
  const listed =
    (call.allowed && !read.forbidden) || (read.allowed && !call.forbidden);
  return {
    decision: listed ? "allow" : "deny",
    policyIds: [...new Set([...call.reasons, ...read.reasons])].sort(),
    groups,
  };
}
