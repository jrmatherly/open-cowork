import { createHash } from "node:crypto";
import { type Keyring, mintToken, open, seal } from "@open-cowork/core";

/** A per-user model key, `ocw_k_` + 43 base64url characters, and its sha256. */
export function generateModelKey(): { key: string; sha256: Buffer } {
  const { token, sha256 } = mintToken("key");
  return { key: token, sha256 };
}

/** cpa-key-billing's scope for a key: hex(sha256("cli-proxy-api:caller-scope:v1\0" + key)), as CPA derives it. */
export function callerScope(key: string): string {
  return createHash("sha256")
    .update(`cli-proxy-api:caller-scope:v1\0${key}`, "utf8")
    .digest("hex");
}

/** The stored 10-character prefix, so nothing is decrypted to show a key. */
export function keyPreview(row: { prefix: string }): string {
  return `${row.prefix}…`;
}

const aad = (userId: string) => Buffer.from(`llm_keys:${userId}`);

export function sealKey(
  key: string,
  userId: string,
  keyring: Keyring,
): Promise<{ ciphertext: Buffer; nonce: Buffer; keyId: string }> {
  return seal(keyring, Buffer.from(key, "utf8"), aad(userId));
}

export async function openKey(
  row: { ciphertext: Uint8Array; nonce: Uint8Array; key_id: string },
  userId: string,
  keyring: Keyring,
): Promise<string> {
  const plain = await open(
    keyring,
    {
      ciphertext: Buffer.from(row.ciphertext),
      nonce: Buffer.from(row.nonce),
      keyId: row.key_id,
    },
    aad(userId),
  );
  return plain.toString("utf8");
}
