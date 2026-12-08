// Copied from different-ai/openwork apps/app/src/app/lib/den-device-login.ts @ cd51d80 (verbatim function bodies). Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Copied from different-ai/openwork apps/app/src/app/lib/device-login-flow.ts @ cd51d80 (verbatim function bodies). Copyright (c) 2026 Different AI. MIT License; see NOTICE.
// Line ranges are listed in scripts/drift.mjs. Each wrapper is new code that feeds a response body to
// the copied check in place of the source's fetch; the copied lines throw where the client rejects.
// Local stubs: none.

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// new code: wraps the /v1/features payload check in readDeviceLoginDeployment.
export function deviceLoginEnabled(payload: unknown): boolean {
  if (!record(payload) || !record(payload.features) || typeof payload.features.remoteDesktopDeviceLogin !== "boolean") {
    throw new Error("Invalid device discovery response.");
  }
  return payload.features.remoteDesktopDeviceLogin;
}

// new code: wraps the /v1/me and /v1/me/orgs checks in denDeviceLogin.enroll.
export function enrollChecks(payload: unknown, organizations: unknown): void {
  if (!record(payload) || !record(payload.user) || !record(payload.session)) throw new Error("Invalid device session.");
  const user = payload.user;
  const approvedOrgId = payload.session.activeOrganizationId;
  if (typeof user.id !== "string" || !user.id || typeof user.email !== "string" || !user.email || typeof approvedOrgId !== "string" || !approvedOrgId) throw new Error("Invalid device identity.");
  if (!record(organizations) || organizations.activeOrgId !== approvedOrgId || !Array.isArray(organizations.orgs)) throw new Error("Device organization changed.");
  const org: unknown = organizations.orgs.find((entry: unknown) => record(entry) && entry.id === approvedOrgId);
  if (!record(org) || typeof org.name !== "string" || !org.name) throw new Error("Approved organization is unavailable.");
}

// new code: wraps the /api/auth/device/code response check; `started.response.ok` stands for a 2xx status.
export function deviceCodeChecks(started: { response: { ok: boolean } }, body: unknown): void {
  if (!started.response.ok || !record(body) || typeof body.device_code !== "string" || !body.device_code || typeof body.user_code !== "string" || !body.user_code) throw new Error("invalid response");
}

// new code: wraps the /api/auth/device/token approval check; `polled.response.ok` stands for a 2xx status.
export function deviceTokenApproved(polled: { response: { ok: boolean } }, payload: unknown): boolean {
  if (polled.response.ok && record(payload) && typeof payload.access_token === "string" && payload.access_token) {
    return true;
  }
  return false;
}
