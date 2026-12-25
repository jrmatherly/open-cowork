import { expect, test } from "vitest";
import {
  hashToken,
  mintToken,
  parseToken,
  randomUserCode,
  TOKEN_PREFIX,
} from "./tokens.js";

test("mint shape", () => {
  const { token, sha256 } = mintToken("session");
  expect(token).toMatch(/^ocw_s_[A-Za-z0-9_-]{43}$/);
  expect(sha256.equals(hashToken(token))).toBe(true);
});

test("every kind mints a token under its own prefix that parses only as that kind", () => {
  for (const kind of Object.keys(
    TOKEN_PREFIX,
  ) as (keyof typeof TOKEN_PREFIX)[]) {
    const { token } = mintToken(kind);
    expect(token.startsWith(TOKEN_PREFIX[kind])).toBe(true);
    for (const other of Object.keys(
      TOKEN_PREFIX,
    ) as (keyof typeof TOKEN_PREFIX)[])
      expect(parseToken(other, token)).toBe(other === kind ? token : null);
  }
});

test("a_runner_secret_has_its_own_prefix_and_shape", () => {
  const secret = `ocw_r_${"a".repeat(43)}`;
  expect(parseToken("runner", secret)).toBe(secret);
  // The whole runner token has a JSON head before the secret; only the secret has this shape.
  expect(parseToken("runner", `eyJ2IjoyfQ.${secret}`)).toBeNull();
  for (const kind of ["session", "grant", "mcp", "key"] as const)
    expect(parseToken(kind, secret), kind).toBeNull();
});

test("two mints differ", () => {
  expect(mintToken("mcp").token).not.toBe(mintToken("mcp").token);
});

test("hashToken is the SHA-256 of the whole UTF-8 string, prefix included", () => {
  // The FIPS 180-2 test vector for SHA-256("abc").
  expect(hashToken("abc").toString("hex")).toBe(
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
  const { token } = mintToken("key");
  expect(hashToken(token).equals(hashToken(token.slice(6)))).toBe(false);
});

test("parseToken rejects malformed tokens", () => {
  const { token } = mintToken("grant");
  expect(parseToken("grant", token)).toBe(token);
  for (const bad of [
    undefined,
    "",
    token.slice(0, -1),
    `${token}A`,
    `ocw_s_${token.slice(6)}`,
    token.replace(/.$/, "*"),
    `${token.slice(0, -1)}=`,
    ` ${token}`,
    `${token}\n`,
  ])
    expect(parseToken("grant", bad)).toBeNull();
});

test("user code", () =>
  expect(randomUserCode()).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ2-9]{8}$/));

test("user codes use every alphabet character and nothing else", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 500; i++) for (const c of randomUserCode()) seen.add(c);
  expect([...seen].sort().join("")).toBe(
    [..."BCDFGHJKLMNPQRSTVWXZ23456789"].sort().join(""),
  );
});
