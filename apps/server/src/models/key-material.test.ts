import { randomBytes } from "node:crypto";
import { DecryptError, hashToken } from "@open-cowork/core";
import { expect, test } from "vitest";
import { U1, U2 } from "../testing/identity.js";
import {
  callerScope,
  generateModelKey,
  keyPreview,
  openKey,
  sealKey,
} from "./key-material.js";

test("generateModelKey format", () => {
  const { key, sha256 } = generateModelKey();
  expect(key).toMatch(/^ocw_k_[A-Za-z0-9_-]{43}$/);
  expect(sha256.equals(hashToken(key))).toBe(true);
});

test("callerScope matches CPA's derivation", () => {
  // printf 'cli-proxy-api:caller-scope:v1\0test-key' | shasum -a 256
  expect(callerScope("test-key")).toBe(
    "a420e246227b259b532446574f6fd7719cc2d7f551efd9944f93422b96811a56",
  );
});

test("keyPreview shows only the stored prefix", () => {
  expect(keyPreview({ prefix: "ocw_k_AbCd" })).toBe("ocw_k_AbCd…");
});

test("seal/open round-trips and binds the user", async () => {
  const keyring = { current: "k1", keys: new Map([["k1", randomBytes(32)]]) };
  const { key } = generateModelKey();
  const { keyId, ...sealed } = await sealKey(key, U1, keyring);
  const row = { ...sealed, key_id: keyId };
  expect(await openKey(row, U1, keyring)).toBe(key);
  await expect(openKey(row, U2, keyring)).rejects.toThrow(DecryptError);
});
