// Copied from AI-OS-MultiUser packages/core/src/crypto/aead.test.ts @ ff1417a8 (adapted).
// Copyright (c) 2026 Nate Herk. MIT License; see NOTICE.
import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import type { Keyring } from "../config/config.js";
import { DecryptError, open, seal } from "./aead.js";

// new code: tests take a keyring, not a bare key; the note-specific tests are dropped.
const ring = (current: string, ...ids: string[]): Keyring => ({
  current,
  keys: new Map([current, ...ids].map((id) => [id, randomBytes(32)])),
});
const keyring = ring("k1");
const aad = Buffer.from("upstream:alice:github:access", "utf8");
const plain = Buffer.from("Private ✓", "utf8");

it("a sealed value opens with the same key and associated data", async () => {
  const sealed = await seal(keyring, plain, aad);
  expect((await open(keyring, sealed, aad)).equals(plain)).toBe(true);
});

it("a value sealed without associated data opens without it", async () => {
  expect((await open(keyring, await seal(keyring, plain))).equals(plain)).toBe(
    true,
  );
});

it("another associated data fails to open", async () => {
  const sealed = await seal(keyring, plain, aad);
  await expect(
    open(keyring, sealed, Buffer.from("other")),
  ).rejects.toBeInstanceOf(DecryptError);
  await expect(open(keyring, sealed)).rejects.toBeInstanceOf(DecryptError);
});

it("another key under the same id fails to open it", async () => {
  const sealed = await seal(keyring, plain, aad);
  await expect(open(ring("k1"), sealed, aad)).rejects.toBeInstanceOf(
    DecryptError,
  );
});

// new code: tampering with either sealed field must fail, not return altered bytes.
it("a flipped ciphertext or nonce bit fails to open", async () => {
  const sealed = await seal(keyring, plain, aad);
  const flip = (b: Buffer) => {
    const c = Buffer.from(b);
    c[0] = (c[0] ?? 0) ^ 1;
    return c;
  };
  await expect(
    open(keyring, { ...sealed, ciphertext: flip(sealed.ciphertext) }, aad),
  ).rejects.toBeInstanceOf(DecryptError);
  await expect(
    open(keyring, { ...sealed, nonce: flip(sealed.nonce) }, aad),
  ).rejects.toBeInstanceOf(DecryptError);
});

it("two seals of the same value have different nonces", async () => {
  const a = await seal(keyring, plain, aad);
  const b = await seal(keyring, plain, aad);
  expect([a.nonce.length, b.nonce.length]).toEqual([12, 12]);
  expect(a.nonce.equals(b.nonce)).toBe(false);
  // The ciphertext is the plaintext's length plus the 16-byte tag.
  expect(a.ciphertext.length).toBe(plain.length + 16);
});

it("a key that is not 32 bytes is refused", async () => {
  const short: Keyring = {
    current: "k1",
    keys: new Map([["k1", randomBytes(16)]]),
  };
  await expect(seal(short, plain)).rejects.toThrow(/32 bytes/);
});

it("a DecryptError says only that decryption failed", async () => {
  const sealed = await seal(keyring, Buffer.from("SECRET"), aad);
  const e = await open(ring("k1"), sealed, aad).catch((x) => x);
  expect(e).toBeInstanceOf(DecryptError);
  expect(e.message).toBe("Decryption failed");
  expect(e.cause).toBeUndefined();
  expect(String(e.stack)).not.toContain("SECRET");
});

// new code: the keyring behaviour is ours; AI-OS seals under one bare key.
it("keyring rotation: rows sealed under k1 still open after k2 becomes current", async () => {
  const k1 = { current: "k1", keys: new Map([["k1", Buffer.alloc(32, 1)]]) };
  const s = await seal(k1, Buffer.from("x"), Buffer.from("aad"));
  expect(s.keyId).toBe("k1");
  const k2 = {
    current: "k2",
    keys: new Map([
      ["k2", Buffer.alloc(32, 2)],
      ["k1", Buffer.alloc(32, 1)],
    ]),
  };
  expect((await open(k2, s, Buffer.from("aad"))).toString()).toBe("x");
  expect((await seal(k2, Buffer.from("y"))).keyId).toBe("k2");
  await expect(
    open(k2, { ...s, keyId: "k9" }, Buffer.from("aad")),
  ).rejects.toThrow(DecryptError);
  await expect(open(k2, s, Buffer.from("other"))).rejects.toThrow(DecryptError);
});

// new code: a keyring whose current id has no key is a programming error, not a silent seal.
it("a keyring whose current id has no key refuses to seal", async () => {
  const broken: Keyring = {
    current: "k2",
    keys: new Map([["k1", randomBytes(32)]]),
  };
  await expect(seal(broken, plain)).rejects.toThrow(/current key/);
});
