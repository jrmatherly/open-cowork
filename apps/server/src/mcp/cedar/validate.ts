// The root export is the bundler build; Node needs the nodejs one.
import { checkParsePolicySet } from "@cedar-policy/cedar-wasm/nodejs";

/** Parse check only: ToolHive has no schema to validate against. */
export async function validateCedar(
  text: string,
): Promise<{ ok: true } | { ok: false; errors: string[] }> {
  const answer = checkParsePolicySet({ staticPolicies: text });
  if (answer.type === "success") return { ok: true };
  return { ok: false, errors: answer.errors.map((e) => e.message) };
}
