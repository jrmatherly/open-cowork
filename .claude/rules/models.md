---
paths:
    - "apps/server/src/models/**"
    - "apps/server/src/testing/models.ts"
    - "apps/server/src/testing/cpa-http.ts"
    - "scripts/cpa/**"
---

# Models, keys and the cpa-key-billing plugin

- **Source of truth.** The plugin's behaviour comes from its source at the version the deploy pins (v1.5.6 live since 2026-12-16; check the deploy repo before relying on it), not from its README or memory. It is public; read it with `gh api "repos/haowang02/cpa-plugin-key-billing/contents/<path>?ref=<tag>" --jq .content | base64 -d`. Cite `file:line` in plans and tests.
- **Plugin facts this code relies on** (re-check them when the pin moves):
  - A key the plugin has no routes for may use any credential; there is no default route.
  - A CPA key becomes `in_config` only through `POST /keys/sync`. The plugin also records any caller it bills as a key row (`in_config` false, no `deleted_at`); that row is listed and can be bound like a synced one. A key that has neither synced nor been billed is unknown to the plugin.
  - `PUT /keys/routes` replaces a key's whole bindings (route ids and inline rule fields). To add a route to a key open-cowork does not own, send its current `route_bindings` back with the id added.
  - Plan binds (`/keys/bind`) do not touch route bindings; a synced-out key keeps its bindings when it is synced back in.
- **Ownership.** open-cowork owns a CPA key only when its hash is in `app.llm_keys`. Never remove any other key (including an `ocw_k_` key with no row); log and leave it. Plugin writes for owned keys use scopes from `app.llm_keys`. Apart from the full-list `/keys/sync`, the only write to other keys is the `CPA_SERVICE_KEY_ROUTE` binding in the reconciler.
- **CPA's own management API.** CPA retires its built-in `/v0/management` routes on 2027-01-01 00:00 UTC (notice in its README, read 2026-12-20). Use `/v8/management` for them. Routes a plugin defines, such as `/v0/management/plugins/cpa-key-billing/…`, stay.
- **`scripts/cpa`** runs `pod.mjs` inside the open-cowork server pod, which holds the management key and may reach the proxy. The key and the service keys never leave that pod. Test: `node --test scripts/cpa/pod.test.mjs`.
- **Fail closed for model keys.** A model key must not stay in CPA unbound, or unrouted while `CPA_USER_KEY_ROUTE` is set: remove it and let a later pass re-add it. Known gap: a key already in CPA whose plan rebind fails keeps its old plan until a later pass.
- **Fakes** (`apps/server/src/testing/models.ts`) should list keys the way the plugin does. Today `fakeBilling.listKeys` lists only scopes with a plan or a route; use `keyRows` for a synced key with neither.
- Checks that need key plaintext or plugin management reads on the live system belong to the deploy repo's session or the owner, not this one (hard rules 4 and 7).
