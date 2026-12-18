---
paths:
    - "packages/core/src/db/**"
    - "packages/core/src/testing/**"
    - "**/migrations/**"
---

# Database and migrations

- **Layout:**
  - All app tables live in schema `app`. Better Auth owns schema `auth`. The migrations table is `public.cowork_migrations`.
  - Only `packages/core/src/db` and `packages/core/src/testing` import `kysely` (enforced by a Biome rule). Everything else goes through `withTx(db, fn)`.
- **A committed migration is never edited.** Change things with a new migration whose name is reserved in the roadmap's Consistency ledger; reserve the next number after the highest in the ledger (names are reserved before their files exist, so never count only `packages/core/src/db/migrations/`). The runner applies unrecorded names in list order.
- **Sealed data:**
  - Columns stay beside their `nonce` and `key_id` (`^k[0-9]{1,4}$`), from `seal(config.keyring, …)`. Never store a plaintext secret.
  - Token tables store `sha256 bytea` (32 bytes) only.
- **`audit_log`:**
  - It is append-only. A trigger refuses update and delete, and the `before insert` chain check rejects a wrong `seq` or `prev_hash`.
  - Call `appendAudit` last in the caller's transaction.
- **Tests:**
  - Use `forEachEngine` (PGlite, plus PostgreSQL when `TEST_PG_URL` is set).
  - Lock and concurrency tests run on **PostgreSQL only, with separate pools**. PGlite shares one connection, and its advisory locks are re-entrant.
- **Pinned column types live in the committed migrations** (`packages/core/src/db/migrations/`; first set in the P0 plan's Tasks 4–5, now in `docs/superpowers/plans/completed/`). A plan that needs a column adds it in its own migration.
