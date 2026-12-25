import { createHash, randomBytes } from "node:crypto";

export const TOKEN_PREFIX = {
  session: "ocw_s_",
  grant: "ocw_g_",
  mcp: "ocw_m_",
  key: "ocw_k_",
  runner: "ocw_r_",
} as const;

export type TokenKind = keyof typeof TOKEN_PREFIX;

const SHAPE: Record<TokenKind, RegExp> = {
  session: /^ocw_s_[A-Za-z0-9_-]{43}$/,
  grant: /^ocw_g_[A-Za-z0-9_-]{43}$/,
  mcp: /^ocw_m_[A-Za-z0-9_-]{43}$/,
  key: /^ocw_k_[A-Za-z0-9_-]{43}$/,
  runner: /^ocw_r_[A-Za-z0-9_-]{43}$/,
};

/** SHA-256 of the UTF-8 token, prefix included. Only this hash is stored. */
export function hashToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

export function mintToken(kind: TokenKind): { token: string; sha256: Buffer } {
  // 32 random bytes are always 43 base64url characters.
  const token = TOKEN_PREFIX[kind] + randomBytes(32).toString("base64url");
  return { token, sha256: hashToken(token) };
}

/** Returns `raw` when it has the shape of a `kind` token, so a malformed bearer never reaches the database. */
export function parseToken(
  kind: TokenKind,
  raw: string | undefined,
): string | null {
  return raw !== undefined && SHAPE[kind].test(raw) ? raw : null;
}

const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ23456789";
// The largest multiple of the alphabet size that fits in a byte; bytes at or above it are redrawn, so every character is equally likely.
const USER_CODE_LIMIT = 256 - (256 % USER_CODE_ALPHABET.length);

export function randomUserCode(): string {
  let code = "";
  while (code.length < 8) {
    for (const byte of randomBytes(16)) {
      if (byte >= USER_CODE_LIMIT) continue;
      code += USER_CODE_ALPHABET[byte % USER_CODE_ALPHABET.length];
      if (code.length === 8) break;
    }
  }
  return code;
}
