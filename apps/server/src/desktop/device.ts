import { randomBytes } from "node:crypto";
import {
  appendAudit,
  hashToken,
  randomUserCode,
  withTx,
} from "@open-cowork/core";
import type { ServerDeps } from "../deps.js";
import { createDesktopSession, DESKTOP_SESSION_TTL_MS } from "./sessions.js";

export const DEVICE_CLIENT_ID = "openwork-desktop-device";
export const DEVICE_TTL_S = 600;
export const DEVICE_INTERVAL_S = 5;
const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
// R45: a client whose timer runs a little fast is not told to slow down.
const POLL_SLACK_MS = 1_000;
const SLOW_DOWN_STEP_S = 5;

export type DeviceCodeBody = {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
};

export type DeviceError =
  | "authorization_pending"
  | "slow_down"
  | "access_denied"
  | "expired_token"
  | "invalid_grant"
  | "invalid_client"
  | "unsupported_grant_type";

export type PollResult =
  | {
      status: 200;
      body: { access_token: string; token_type: "Bearer"; expires_in: number };
    }
  | { status: 400; body: { error: DeviceError; error_description?: string } };

type Deps = Pick<ServerDeps, "db" | "now" | "config" | "log">;

/** Uppercases, drops spaces and dashes; null unless eight of `[A-Z0-9]` remain. */
export function normaliseUserCode(raw: string): string | null {
  const code = raw.toUpperCase().replace(/[\s-]/g, "");
  return /^[A-Z0-9]{8}$/.test(code) ? code : null;
}

/** `XXXX-XXXX`, as the user reads it. */
export const displayUserCode = (code: string) =>
  `${code.slice(0, 4)}-${code.slice(4)}`;

const isUniqueViolation = (e: unknown) =>
  typeof e === "object" && e !== null && "code" in e && e.code === "23505";

/** `newUserCode` is a seam for tests; a `user_code` collision retries once with a fresh one. */
export async function startDevice(
  deps: Pick<ServerDeps, "db" | "now" | "config">,
  clientId: string,
  newUserCode: () => string = randomUserCode,
): Promise<DeviceCodeBody> {
  const now = deps.now();
  // No prefix: the client treats it as opaque, and it never travels as a bearer.
  const deviceCode = randomBytes(32).toString("base64url");
  const insert = (userCode: string) =>
    deps.db.kysely
      .insertInto("app.device_codes")
      .values({
        device_sha256: hashToken(deviceCode),
        user_code: userCode,
        client_id: clientId,
        interval_seconds: DEVICE_INTERVAL_S,
        created_at: new Date(now),
        expires_at: new Date(now + DEVICE_TTL_S * 1000),
      })
      .execute();
  let userCode = newUserCode();
  try {
    await insert(userCode);
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    userCode = newUserCode();
    await insert(userCode);
  }
  const page = `${deps.config.publicUrl}/device`;
  return {
    device_code: deviceCode,
    user_code: userCode,
    verification_uri: page,
    verification_uri_complete: `${page}?user_code=${userCode}`,
    expires_in: DEVICE_TTL_S,
    interval: DEVICE_INTERVAL_S,
  };
}

const fail = (error: DeviceError): PollResult => ({
  status: 400,
  body: { error },
});

/** One RFC 8628 token poll. An approved code is spent and its session minted in one transaction. */
export async function pollDevice(
  deps: Deps,
  input: { grantType: string; deviceCode: string; clientId: string },
  userAgent?: string,
  ip?: string,
): Promise<PollResult> {
  if (input.grantType !== DEVICE_GRANT_TYPE) {
    return fail("unsupported_grant_type");
  }
  if (input.clientId !== DEVICE_CLIENT_ID) return fail("invalid_client");
  const now = new Date(deps.now());
  const sha = hashToken(input.deviceCode);
  const row = await deps.db.kysely
    .selectFrom("app.device_codes")
    .select([
      "id",
      "status",
      "user_id",
      "org_id",
      "interval_seconds",
      "last_polled_at",
      "expires_at",
    ])
    .where("device_sha256", "=", sha)
    .executeTakeFirst();
  if (row === undefined) return fail("invalid_grant");
  if (row.expires_at.getTime() <= now.getTime()) return fail("expired_token");
  if (row.status === "consumed") return fail("invalid_grant");
  const tooSoon =
    row.last_polled_at !== null &&
    now.getTime() - row.last_polled_at.getTime() <
      row.interval_seconds * 1000 - POLL_SLACK_MS;
  await deps.db.kysely
    .updateTable("app.device_codes")
    .set({
      last_polled_at: now,
      ...(tooSoon && {
        interval_seconds: row.interval_seconds + SLOW_DOWN_STEP_S,
      }),
    })
    .where("id", "=", row.id)
    .execute();
  if (tooSoon) return fail("slow_down");
  if (row.status === "denied") return fail("access_denied");
  if (row.status === "pending") return fail("authorization_pending");

  const minted = await withTx(deps.db, async (t) => {
    // Conditional, so two concurrent polls cannot both mint a session.
    const claimed = await t
      .updateTable("app.device_codes")
      .set({ status: "consumed" })
      .where("id", "=", row.id)
      .where("status", "=", "approved")
      .returning(["user_id", "org_id"])
      .executeTakeFirst();
    if (
      claimed === undefined ||
      claimed.user_id === null ||
      claimed.org_id === null
    ) {
      return null;
    }
    const { token } = await createDesktopSession(
      deps,
      {
        userId: claimed.user_id,
        orgId: claimed.org_id,
        via: "device",
        userAgent,
      },
      t,
    );
    const line = await appendAudit(t, {
      actorSub: claimed.user_id,
      actorKind: "user",
      action: "desktop.session.created",
      after: { via: "device" },
      ip,
      result: "ok",
    });
    return { token, line };
  });
  if (minted === null) return fail("invalid_grant");
  deps.log(minted.line);
  return {
    status: 200,
    body: {
      access_token: minted.token,
      token_type: "Bearer",
      expires_in: DESKTOP_SESSION_TTL_MS / 1000,
    },
  };
}

/** The pending, unexpired code `userCode` names, for the approval page; else null. */
export async function pendingDevice(
  deps: Pick<ServerDeps, "db" | "now">,
  userCode: string,
): Promise<{ userCode: string; createdAt: Date } | null> {
  const row = await deps.db.kysely
    .selectFrom("app.device_codes")
    .select(["user_code", "created_at"])
    .where("user_code", "=", userCode)
    .where("status", "=", "pending")
    .where("expires_at", ">", new Date(deps.now()))
    .executeTakeFirst();
  return row === undefined
    ? null
    : { userCode: row.user_code, createdAt: row.created_at };
}

/** Approves or denies a pending code for `userId`. A code already decided is `not_found`. */
export async function decideDevice(
  deps: Deps,
  opts: {
    userCode: string;
    userId: string;
    decision: "approve" | "deny";
    ip?: string;
  },
): Promise<"ok" | "not_found" | "expired"> {
  const now = new Date(deps.now());
  const result = await withTx(deps.db, async (t) => {
    const row = await t
      .selectFrom("app.device_codes")
      .select(["id", "expires_at"])
      .where("user_code", "=", opts.userCode)
      .where("status", "=", "pending")
      .forUpdate()
      .executeTakeFirst();
    if (row === undefined) return "not_found" as const;
    if (row.expires_at.getTime() <= now.getTime()) return "expired" as const;
    await t
      .updateTable("app.device_codes")
      .set({
        status: opts.decision === "approve" ? "approved" : "denied",
        user_id: opts.userId,
        org_id: deps.config.org.id,
      })
      .where("id", "=", row.id)
      .execute();
    return appendAudit(t, {
      actorSub: opts.userId,
      actorKind: "user",
      action:
        opts.decision === "approve"
          ? "desktop.device.approved"
          : "desktop.device.denied",
      ip: opts.ip,
      result: "ok",
    });
  });
  if (result === "not_found" || result === "expired") return result;
  deps.log(result);
  return "ok";
}
