// Copied from AI-OS-MultiUser packages/core/src/crypto/aead.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { randomBytes, webcrypto } from "node:crypto";
import type { Keyring } from "../config/config.js";

// new code: a sealed value records the keyring id it was sealed under, so a KEK can rotate.
export type Sealed = { ciphertext: Buffer; nonce: Buffer; keyId: string };

/** Wrong key, wrong associated data, altered bytes, or an unknown key id. The message is fixed, so it carries nothing from the input. */
export class DecryptError extends Error {
  override name = "DecryptError"; // new code: so a 500 log line names the class, not "Error".
  constructor() {
    super("Decryption failed");
  }
}

const NONE = Buffer.alloc(0);

function importKey(key: Buffer): Promise<webcrypto.CryptoKey> {
  if (key.length !== 32) throw new RangeError("A key must be 32 bytes");
  return webcrypto.subtle.importKey("raw", key, "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

/** AES-256-GCM under `keyring.current` and a fresh 12-byte nonce. The ciphertext ends in the 16-byte tag. */
export async function seal(
  keyring: Keyring,
  plaintext: Buffer,
  aad: Buffer = NONE,
): Promise<Sealed> {
  // new code: pick the current key from the keyring.
  const keyId = keyring.current;
  const key = keyring.keys.get(keyId);
  if (key === undefined) throw new Error("The keyring has no current key");
  const nonce = randomBytes(12);
  const ciphertext = await webcrypto.subtle.encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: aad },
    await importKey(key),
    plaintext,
  );
  return { ciphertext: Buffer.from(ciphertext), nonce, keyId };
}

export async function open(
  keyring: Keyring,
  { ciphertext, nonce, keyId }: Sealed,
  aad: Buffer = NONE,
): Promise<Buffer> {
  // new code: the key comes from the row's key id; an unknown id is a decryption failure.
  const key = keyring.keys.get(keyId);
  if (key === undefined) throw new DecryptError();
  const k = await importKey(key);
  try {
    return Buffer.from(
      await webcrypto.subtle.decrypt(
        { name: "AES-GCM", iv: nonce, additionalData: aad },
        k,
        ciphertext,
      ),
    );
  } catch {
    throw new DecryptError();
  }
}
