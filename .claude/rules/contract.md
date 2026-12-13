---
paths:
    - "packages/contract/**"
---

# Client contract (`@open-cowork/contract`)

- This package is the only allowed source for "what the stock OpenWork desktop app accepts".
  - Function bodies are copied **verbatim** from the MIT client at `cd51d80`, with only local stubs for imports. List each stub in a comment.
  - Never rewrite a copied body to make a test pass. Fix the server response instead.
- **`accepts.*`** functions take one body, with two exceptions:
  - `meForDevice(me, orgs)` checks `/v1/me` and `/v1/me/orgs` together, matching `den-device-login.ts:115-123`.
  - `llmProviderConnect(connect, listed)` checks a connect body against the provider the list returned, matching `cloud-provider-sync.ts` `parseProviderConnection`.
- **`desktopConfig`** checks `isRecord` only. `normalizeDesktopConfig` isn't self-contained, so it isn't copied.
- **`remoteDevices`** checks `isRecord` and a `devices` array only, for the same reason: `remoteDeviceListResponseSchema` imports two other `@openwork/types` modules.
- **Fixtures** use placeholder hosts (`*.example.test`) and never real tokens.
- **Drift:**
  - `OPENWORK_SRC=<clone at cd51d80> pnpm --filter @open-cowork/contract test drift` must report 0 differences.
  - On a desktop version bump, repoint the pinned commit, rerun drift, and re-run gate G3 (live desktop check) before trusting the change.
- Server code checks its responses with `expect(accepts.<name>(body)).toBe(true)`. Never assert a shape by hand where an `accepts` function exists.
