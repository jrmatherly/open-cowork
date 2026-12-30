# Upstream OAuth: token-exchange spike results

This page records what the ToolHive token-exchange spike measured, and which fallback each result chose. The spike runs vMCP against a stub token service in kind, from `apps/server/test/toolhive-smoke/exchange/`, and its runner is the guard for every ToolHive upgrade.

## Setup

- ToolHive operator and CRD charts 0.77.0 (the version these results were measured on), in kind, with Envoy Gateway v1.10.0 installed by the shared smoke set-up.
- Three backends behind one `VirtualMCPServer`: two with a `tokenExchange` auth config (audiences `urn:open-cowork:upstream:a` and `…:b`), and one with none, standing in for the shared-credential backends.
- A stub token service on plain HTTP. It answers user A's token for audience `a` only, refuses user B for both audiences with `invalid_grant`, and answers `client_credentials` with a non-secret probe token.

## Results (2026-12-08)

| Item | Result | What it means |
|---|---|---|
| `subject_token` | Pass | vMCP sends the caller's own bearer as `subject_token`, with `subject_token_type` in URN form, a `requested_token_type`, the configured `audience` and HTTP Basic client authentication. |
| `injected_bearer` | Pass | The backend receives `Bearer <exchanged token>`. |
| `plain_backend_gets_no_bearer` | Pass | A backend with no auth config receives no `Authorization` header, so a user's open-cowork token never reaches a third-party host. |
| `failure_isolation` | Pass | A backend whose exchange fails (`invalid_grant`) is left out of that user's `tools/list`; the session stays usable for the others. No placeholder token is needed. Qualified on 2026-12-18; see below. |
| `all_backends_fail` | Pass | With every exchange refused, `initialize` still answers 200 and the session lists the two composite tools only. No shared-credential backend is needed to keep sessions alive. |
| `composites_beside_exchange_backends` | Pass | The composite tools sit beside exchange backends, the desktop probe replay passes, and the helper gets no exchange. |
| `http_token_url` | Pass | An `http://` token URL is accepted and used. No certificate is needed for the internal token service. |
| `exchange_per_call` | Pass | No caching: 18 exchanges for 3 tool calls, about 6 per call, because vMCP exchanges on every backend HTTP request. Revocation takes effect on the next request. |
| `health_probe` | Info | About 16 `client_credentials` requests a minute for two exchange backends. The token service must answer them at once and without a database lookup. |
| `cedar_backend_id` | Pass | Cedar's `Backend::"<id>"` is the `MCPServerEntry` name: removing the grant on one entry gives 403 on its tools, and restoring it gives 200. |

## Later measurement (2026-12-18, ToolHive 0.80.0)

vMCP keeps each member's aggregated tool list for a short time (about 30 seconds) and shares it across that member's sessions, whichever client opened them. So `failure_isolation` holds only for the session that built the list:

- If a session whose exchange is refused builds the list, the backend is missing for every session of that member until the list is rebuilt, including clients whose exchange would succeed.
- If a session whose exchange succeeds builds it, the backend is listed for every session of that member. A refused client sees its tools, and a call answers an error result.

Every call still runs its own exchange, so a refused client never reaches the backend. The exchange for our own backends, such as `remote-session` and `cowork-files`, accepts every live member token except the app-page credential described below. Each backend checks the client kind itself and answers an error result to a client kind it refuses. So a CLI or workspace session no longer hides them from the same member's desktop. A third-party backend whose exchange refuses one client kind, such as an automation the member has not allowed, can also be hidden this way.

That case was measured on 2026-12-23. An automation whose exchange is refused opened a session first. The desktop session opened after it lacked the vendor's tools and had not recovered after 60 seconds, because an open session rebuilds its list only when a backend changes. A new session had them after 30 seconds. The patched vMCP image (`images/vmcp`, part 7) puts the client id in the cache key, so the desktop gets them at once. On the stock image the fault remains.

## Later change (2026-12-23)

The helper now gets an exchange too, for the audience `urn:open-cowork:helper`, so that it knows whose private skills to serve. Our token service answers that audience for every token, because a refusal would hide the composite tools. `composites_beside_exchange_backends` and `all_backends_fail` now check that they stay.

## Later change (2026-12-25)

The desktop now also gets a credential that only opens app pages (client kind `app-host`). The exchange refuses it for every vendor and for our own backends, and answers it only for the helper. On the patched vMCP image the refusal hides nothing from the member's desktop, because the client id is in the cache key. On the stock image no app page opens, so leave `MCP_APP_RESOURCES` empty there: the server then mints no such credential.

## Fallbacks taken

None. Every item that had a fallback passed, so the token service answers `invalid_grant` for a user who has not connected, uses plain HTTP, and needs no shared-credential backend.

## Not measured here

- The workspace's own Connections panel. The workspace image now exists (`images/workspace`), but whether its UI has a Connections panel is not yet checked. Until it is, `/connections` is the workspace path.
- Real providers, which the live acceptance run covers.
