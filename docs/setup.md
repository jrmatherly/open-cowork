# Setting up Open CoWork

This page covers what an Open CoWork deployment is made of, every environment variable the server reads, and which settings switch each feature on. It does not cover the cluster manifests: those live in a separate GitOps repository.

## The pieces

| Piece | Role | Required |
|---|---|---|
| Org server (`apps/server`) | The server the OpenWork desktop app connects to. It handles sign-in, pushes models and MCP tools, and keeps each user's upstream connections. | Yes |
| Admin portal (`apps/web`) | Served by the org server under `/admin/` on its own host (`ADMIN_URL`). Keep that host internal. | Yes, built into the server image |
| PostgreSQL 18 or later | All server state. The server runs its migrations at startup. | Yes |
| Pocket ID | The OIDC provider. Users sign in through it, its groups decide who has access, and the server syncs its directory. | Yes |
| ToolHive vMCP | Serves the MCP tools, with per-user and per-group Cedar policies the server writes. | For MCP tools |
| CLIProxyAPI with the `cpa-key-billing` plugin | Serves the models. The server gives each user a model key there, and the plugin enforces budgets. | For models |
| gVisor workspaces | A per-user sandbox in Kubernetes running `openwork-server web`, built from `images/workspace`. The cluster needs the agent-sandbox controller and its `Sandbox` CRD, a `gvisor` RuntimeClass, a node labelled `open-cowork.dev/workspace-node=true`, a `local-path-workspaces` storage class, Gateway API, and Envoy Gateway. Each workspace's `HTTPRoute` attaches to the Gateways `envoy-internal` and `envoy-external` in namespace `network`, and an Envoy Gateway `SecurityPolicy` guards it. | Optional |
| Automations | Kubernetes CronJobs that run `opencode run` on a schedule. They can also [run on a member's computer](#automations-on-a-members-computer). | Optional |

The server image is built from `deploy/Dockerfile` and listens on port 8080. With MCP on, it also listens on 8081 for vMCP. That second port is never routed from outside the cluster; protect it with a NetworkPolicy.

The server reaches Kubernetes (ToolHive policies, workspaces, automations) only when it runs inside a cluster. Each Kubernetes call is aborted after 30 seconds. vMCP calls the server's introspection endpoint through the Service host `open-cowork.open-cowork.svc`, so name the Service and its namespace `open-cowork`.

## Hosts

- `PUBLIC_URL` is the host the desktop app and browsers use, for example `https://cowork.${SECRET_DOMAIN}`.
- `ADMIN_URL` is the admin portal's host, for example `https://cowork-admin.${SECRET_DOMAIN}`. It must differ from the public host.
- Workspaces are served at `ws-<slug>.<parent domain>`, where the parent domain is the public host minus its first label (`${SECRET_DOMAIN}` in the example above). Turning workspaces on refuses a public host with no parent domain.

Both URLs, and `POCKET_ID_ISSUER`, must be `https`, except on `localhost`.

The server's own pages share one stylesheet, served at `/_cowork/pages.css` on the public host, the admin host and every workspace host. On the public and admin hosts it needs no session, because signed-out visitors see these pages too. A proxy or firewall in front of the server must let that path through. The pages follow the browser's light or dark setting.

### Gateway routes for models and tools

Clients call models at CLIProxyAPI and tools at vMCP, not at the server. Your gateway sends these paths of the public host there, and every other path to the server on port 8080:

| Path | Send to | Used by |
|---|---|---|
| `POST /llm/v1/chat/completions`, `GET /llm/v1/models` (exact) | CLIProxyAPI, with `/llm/v1` rewritten to `/v1` | Desktops, the OpenCode CLI, workspaces, automations and personal agents |
| `/mcp/agent` (exact) | vMCP, rewritten to `/mcp` | Desktops |
| `/mcp/agent/connections/tools` (prefix) | vMCP, rewritten to `/mcp` | The OpenCode CLI, workspaces, automations, personal agents, and the server for its skills check, the agents' tools panel, live artifacts and desktop app pages |

Any other `/mcp/agent/connections/<backend>` goes to the server, like every path not in the table. Desktops call the tools of an [app page](#mcp-tools-toolhive-vmcp) there.

- **Port 10444.** Workspaces, automations and personal agents call the public host on this port, which cannot be changed. The gateway needs a second listener there with the same certificate, and the first and third rows routed to it too.
- **Inside the cluster.** The public host must resolve to that gateway for those pods. The server's own calls use the normal port of `PUBLIC_URL`, so its pod must reach that too.
- **Timeouts.** Turn off the request timeout on the chat route, because a reply can stream for minutes. On the two vMCP routes, set it above vMCP's longest tool timeout. On the route to the server, allow at least 120 seconds, which [cloud chat files](#cloud-chat-files) need. Envoy's default of 15 seconds would cut all of these.
- **Model keys.** On the first row, let a request through only when its `Authorization` header is `Bearer ocw_k_` and exactly 43 letters, digits, `-` or `_`. Remove the `X-Api-Key` and `X-Goog-Api-Key` headers, and refuse any query string. CLIProxyAPI also accepts keys in those places, so without this its other keys would work through the public host. Set these checks up before the route can be reached from the internet.
- **Network fence.** Workspaces, automations and personal agents run commands or scripts that a model writes. Fence their pods with NetworkPolicies:
  - Let them reach DNS, the gateway on port 10444, and public addresses on ports 80 and 443. Exclude private, link-local and cluster address ranges from that last rule. If `WORKSPACE_SKILLS_REPO` is on a private address, let workspaces reach that host on port 443 too.
  - Let only the gateway and the server reach workspace pods, on port 8787. Nothing needs to reach automation or personal agent pods.
  - Never let these pods reach CLIProxyAPI directly, because that skips the key checks above. The gateway, the server and any other service of yours that uses it still need to.
- **vMCP's audience.** Set it to `${PUBLIC_URL}/mcp/agent/connections/tools` for every client, without port 10444. The server's introspection answers with that audience.

## Pocket ID

Create one OIDC client for the server, with these callback URLs:

- `${PUBLIC_URL}/api/auth/callback/pocket-id`
- `${ADMIN_URL}/api/auth/callback/pocket-id`

Make the client confidential. The server sends its secret with basic client authentication. The server asks for the scopes `openid`, `profile`, `email` and `groups`, and uses PKCE. It also needs a Pocket ID API key, for the directory sync and for the groups the admin portal edits.

Members of `POCKET_ID_USERS_GROUP` can sign in. Those who are also in `POCKET_ID_ADMINS_GROUP` can use the admin portal. The portal edits only the groups whose names start with `POCKET_ID_GROUP_PREFIX`, plus those two.

### A second client for workspaces

Workspaces need their own confidential OIDC client; its id goes in `WORKSPACE_OIDC_CLIENT_ID`. Envoy Gateway signs users in at each workspace host and asks for the scopes `openid`, `profile`, `email` and `groups`. It does not ask for `offline_access`, so a workspace login ends within about an hour of the user's Pocket ID session: when they sign out there, when the session reaches its duration, or after 20 idle minutes if they did not choose to stay signed in. An open workspace then shows a notice that asks for a reload, until the login works again. One case is different: a user who signs in to Pocket ID while opening the workspace, and does not choose to stay signed in, gets a login that belongs to no session, so none of these end it. Set this client's **Refresh token inactivity timeout** in Pocket ID as well, for example to 12 hours. The default is 30 days. A change reaches an existing login only when it next refreshes.

Earlier versions asked for `offline_access`. After the update, a workspace gets the new scopes at its next start, not at a token cycle. A login made before that start keeps the old behaviour: signing out of Pocket ID does not end it. To end it, the user revokes this client under **My apps** in Pocket ID once the workspace has started again. The login then ends within about an hour.

The server sets no redirect URL, so Envoy Gateway uses its default, `/oauth2/callback` on the workspace host. Register `https://ws-<slug>.${SECRET_DOMAIN}/oauth2/callback` for the workspace hosts.

The server does not hold this client's secret. The policy reads it from a Secret named `ws-oidc` in `WORKSPACE_NAMESPACE`, under the key `client-secret`. Create that Secret on the GitOps side.

## Environment

Every variable can also be given as a file: set `NAME_FILE` to a path, and the server reads the value from that file (trailing whitespace removed). Setting both `NAME` and `NAME_FILE` is an error. An empty value counts as unset. On a bad value the server refuses to start and names the variable, never the value.

### Core (always read)

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `PUBLIC_URL` | Yes | | Public origin, e.g. `https://cowork.${SECRET_DOMAIN}`. |
| `ADMIN_URL` | Yes | | Admin portal origin, on a different host. |
| `DATABASE_URL` | Yes | | `postgres://` or `postgresql://` connection URL. |
| `DATABASE_POOL_MAX` | No | `20` | Postgres connections in the pool, 2 to 100. |
| `AUTH_SECRETS` | Yes | | Session signing secrets, `<version>:<secret>[,…]`, newest first. The version is a number. Each secret is at least 32 characters; `openssl rand -base64 32` makes one. |
| `KEY_ENCRYPTION_KEYS` | Yes | | Keyring for sealed secrets, `k<n>:<base64 of 32 bytes>[,…]`. Each id is `k` and 1 to 4 digits, and ids are unique. `openssl rand -base64 32` makes one key. The first entry seals new rows. To rotate, put a new id first and keep every id a row still uses. |
| `POCKET_ID_ISSUER` | Yes | | Pocket ID's issuer URL. |
| `POCKET_ID_CLIENT_ID` | No | `open-cowork` | The server's OIDC client id. |
| `POCKET_ID_CLIENT_SECRET` | Yes | | The server's OIDC client secret. |
| `POCKET_ID_API_KEY` | Yes | | Pocket ID API key. |
| `POCKET_ID_USERS_GROUP` | No | `cowork_users` | Group whose members can sign in. |
| `POCKET_ID_ADMINS_GROUP` | No | `cowork_admins` | Group whose members are admins, if they are in the users group too. |
| `POCKET_ID_GROUP_PREFIX` | No | `cowork_` | Prefix of the groups the admin portal may edit. |
| `POCKET_ID_SYNC_SECONDS` | No | `300` | Directory sync interval, 60 to 3600. |
| `COWORK_ORG_ID` | No | `org_cowork` | Organization id, `[a-z0-9_-]{1,64}`. Keep it fixed once users exist. |
| `COWORK_ORG_SLUG` | No | `cowork` | Organization slug, `[a-z0-9-]{1,64}`. |
| `COWORK_ORG_NAME` | No | `CoWork` | Display name, 1 to 100 characters. |
| `PORT` | No | `8080` | Main listener. |
| `CLIENT_IP_HEADER` | No | `x-forwarded-for` | Header that carries the client address. |
| `CLIENT_IP_TRUSTED_PROXIES` | No | empty | Comma-separated addresses or CIDRs of your proxies. The client address is the rightmost one in that header that is not in this list. With an empty list, requests whose header holds several addresses share one sign-in rate limit. |

### MCP tools (ToolHive vMCP)

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `MCP_INTROSPECTION_CLIENT_SECRET` | Turns MCP on | | Secret vMCP uses to call the server's token introspection. |
| `MCP_INTROSPECTION_CLIENT_ID` | No | `vmcp-tools` | Client id vMCP uses for introspection. |
| `MCP_NAMESPACE` | No | `mcp` | Namespace of the ToolHive resources. |
| `MCP_POLICY_NAME` | No | `mcp-policy` | Name of the policy resource the server writes. |
| `MCP_VMCP_NAME` | No | `tools` | Name of the `VirtualMCPServer`. |
| `MCP_EXCHANGE_CLIENT_SECRET` | No | | Turns on the token exchange endpoint on the internal port, which vMCP uses to reach upstream services as the user. |
| `MEMBER_SKILLS` | No | `false` | One of `1`, `true`, `0` or `false`; any other value refuses startup. `true` or `1` lets members keep [skills of their own](#members-own-skills). Needs `MCP_INTROSPECTION_CLIENT_SECRET` and `MCP_EXCHANGE_CLIENT_SECRET`; without both the server refuses to start. |
| `INTERNAL_PORT` | No | `8081` | The internal listener for vMCP. |
| `MCP_APP_RESOURCES` | No | empty | Comma-separated `<backend>=ui://…` pairs. Each lets desktops and browser workspaces load that one MCP App page from that backend; anything else stays denied. Adding or removing a pair takes effect at the next policy publish, and the backend must be synced. On a desktop, a removed page also closes as soon as the server restarts without the pair. Needs the patched vMCP image (`images/vmcp`); on the stock image every page stays denied. A vetted page is readable by every member; only its tools need a grant. |

MCP Apps need the ToolHive operator chart value `operator.vmcpImage` set to that image. When two backends list the same `ui://` address, vMCP asks the one whose name sorts first. If that is not the backend in the pair, the page fails to load; the other backend's page is never shown. The admin portal warns about unvetted backends that sort before a vetted one. To withdraw a page, remove its pair and publish. Re-applying an older policy version brings back the pages that version allowed, but only in workspaces: a desktop also needs the pair in `MCP_APP_RESOURCES`. If that version was published before desktops could open app pages, no page opens on a desktop until you publish again. The server then logs `app pages not_ready` when a desktop asks for a token.

Before you add a page, read what it does:

1. List the backend's tools and find the ones that carry `_meta.ui.resourceUri`, or the older `_meta["ui/resourceUri"]`. That value is the `ui://` address.
2. Read the page itself, with `resources/read` on that address. Its HTML runs in the member's chat, in a sandboxed frame. Its ordinary requests reach only the outside addresses it declares in `_meta.ui.csp`, which is on the content that `resources/read` returns, not on the tool. WebRTC is not limited, so it can still send data anywhere. It can also ask OpenWork to open any web address, and that address can carry data out.
3. Check which tools the page could call for a member who has the grant. These are the tools that name this same page, and any tool that names no page and whose `_meta.ui.visibility` includes `app`. On a desktop a page reaches only its own backend's tools. In a workspace it also reaches another backend's, by the full name, so check every backend. Each backend sets these marks itself.
4. Know how writes are approved. OpenWork shows no prompt. A call marked read-only runs at any time, without a click. Any other call runs when the member has just clicked in the page, and is refused otherwise. The backend sets the read-only mark too. Add pages only from a vendor you trust.

The pair fixes the address, not the content: the vendor can change the page later.

App pages open in the desktop app and in the browser workspace's chat, over HTTPS only. A desktop also needs the activation step in [Desktop users](#desktop-users). Without it, the tool still runs and the page is refused. A workspace needs no activation. No desktop opens a page of a backend whose name has a dot or starts with `tools`; the server's start log names such backends. On a desktop, an answer with an image or file in it shows without its page. So does one over about 60 KiB, counted with the call's arguments, unless it also has structured data that fits: then the page opens and the answer's text is left out. A page's call that takes over 60 seconds is reported as unanswered, although it may still have run.

- **Your "ask before use" and deny rules.** A page can't call a tool that such a rule covers, even after a click, in a workspace or in the desktop app. In a workspace that includes the GitHub tools it always asks about. A rule inside one agent's own `permission` doesn't hold for a page. A grant limits a page too.
- **`WORKSPACE_CONNECT_FENCE`.** With it on, a page in a workspace can't use `fetch` or a similar call to reach the outside addresses it declares, so a page that needs live data from them fails. It can still load images, scripts, styles and frames from them. The address of such a load can carry data out, and so can WebRTC.
- **Pages you have not added.** While the list is empty, a workspace shows only the tool's answer. Once it has a pair, any other connector's page shows "Interactive view unavailable" above the answer.
- **When it takes effect.** A running workspace picks up the first pair at its next start or token cycle. If you update from a version whose workspaces did not open app pages, update the server and `WORKSPACE_IMAGE` together, then publish the policy once. Pages you vetted for desktops then open in workspaces too.
- **Updating to a version whose desktops open app pages.** Keep the list empty, or empty it first, until every server pod runs the new version. Then add the pages, publish the policy, and update the vMCP image last.

Test a page's own buttons before you rely on them. vMCP adds the backend's name to every tool name, but a page can use the vendor's own names.

The server offers a `member-tools` MCP backend on the internal port when `MCP_EXCHANGE_CLIENT_SECRET` is set. vMCP needs one entry for it, named exactly `member-tools`, with a token exchange for the audience `urn:open-cowork:member-tools`. Its tools are `notify`, `publish_artifact`, `delete_artifact` and `read_artifact`. Members need a grant for the backend, as for any other. Automations in the cloud and personal agents can call `read_artifact` with the member's grant alone. They can call the other three only when an admin also adds each tool, or the whole backend, to the automation allow-list, in the "Automation allow-list" section of the admin portal's **MCP Grants** page.

`member-tools_notify` lets a member's agent send the member a notice in the OpenWork desktop app. The notice appears as an in-app toast and in the notification bell. It appears as an operating-system notification only when the member has turned on desktop notifications in the app's settings. A member's agents can together send at most 10 notices a minute and 30 a day. Notices are kept 30 days.

`member-tools_publish_artifact` saves a self-contained HTML page to the member's Artifacts page in the OpenWork desktop app. The member can also read their pages, and the pinned ones, in their browser workspace. The Artifacts page there cannot pin or delete one. Publishing a title the member already has replaces that page. `member-tools_read_artifact` returns the member's own page, its data and, for a [live page](#live-artifacts), its query. `member-tools_delete_artifact` deletes one of the member's pages by its title. A page is private to its member. An administrator can pin their own pages for everyone. If the owner is no longer an administrator when they replace a pinned page, the new page is no longer pinned. A page holds at most 512 KiB of HTML and 256 KiB of data, a member keeps at most 50 pages, and a member can publish at most 10 times a minute and 300 times a day. A page cannot fetch or load anything from outside, but it can still send out what it holds through WebRTC. This holds for every page, a member's own included, so pin only pages you trust. A deleted page is removed for good after 30 days, or sooner once the member has deleted 50 more. When a member's access ends, their pages are deleted the same way. Viewing a page in the desktop app needs a connected workspace. On a Mac, a member can also open a page in its own window.

With `WORKSPACE_TOOLS` on, `member-tools` also offers `workspace_shell`, `workspace_read_file`, `workspace_list_files`, `workspace_find_files` and `workspace_write_file`. They work only from the OpenWork desktop app and only on the calling member's own workspace. A call starts a suspended workspace and waits up to a minute for it. It never creates one: the member must have opened their browser workspace once. A command runs for at most 120 seconds. Commands run through these tools are not checked by the workspace's own permission rules. So `workspace_shell` and `workspace_write_file` each refuse to run until two things are true: the published org config sets that tool's own key (`tools_member-tools_workspace_shell` or `tools_member-tools_workspace_write_file`), `tools_member-tools_*` or `tools_*` to `ask`, and the member's desktop app has restarted since and loaded that rule. A grant for the whole `member-tools` backend ("all tools") never includes these five tools. Grant each one by name, on the **MCP Grants** page, to the members who should have it; the change takes effect when you publish the policy. Every accepted call is recorded in the audit log with the tool, the member and the path, the search text or a hash of the command, never the command text, its output or file content. A member can make at most 60 of these calls a minute and 3,000 a day.

#### Live artifacts

A page is a snapshot unless it is published with a query. A live page names up to five tool calls with fixed arguments. They run each time someone opens the page in the desktop app, so it shows fresh data.

- **Before the first use.** After you update to a version with live artifacts, publish the policy once on the **MCP Grants** page. Until then a live page shows a notice instead of its content. The same happens after a rollback to a policy from an older version.
- **Whose data.** The calls run with the connections of the person looking at the page, never the author's. If that person has not connected a service, that part of the page says what to connect.
- **What the calls can reach.** Only tools that their backend marks read-only. The mark is the backend's own claim, so grant only backends you trust. A grant or a block that you set for desktops holds for live pages too. A tool that your org config asks about or denies can't run in one, so an ask rule for every tool turns live pages off. A rule inside one agent's own `permission` doesn't hold.
- **Who can publish one.** Only the desktop app. The CLI, workspaces, automations in the cloud and personal agents publish snapshots.
- **What pinning one means.** Everyone sees the page in their list. Before it reads anything for someone other than its author, that person must allow it on `/artifacts` on the public host. That page names the author, each tool and its arguments. An author could still build a page that sends the data it shows elsewhere, through WebRTC, so pin only pages whose author you trust.
- **Changing one.** Replacing a pinned page unpins it when the old or the new version is live, for administrators too. If the new version is live, everyone else must allow it after you pin it again.
- **Limits.** 4 KiB of arguments and 256 KiB of result per call, 9 seconds for a run, and 60 runs a minute per person. Results are kept in memory for 60 seconds and are never stored or logged. One service that hangs can make a person's first run fail. Opening the page again works once that service answers, or once vMCP drops it.
- **In a browser workspace** a live page shows a notice that asks the member to open it in the desktop app.

### Upstream connections

Turning on a provider in the [table below](#provider-variables) takes two steps.

1. Set its client id and secret, listed below. The provider is then available, but still off.
2. An admin enables it in the admin portal.

Users connect their own accounts, and vMCP uses those connections through the token exchange above. Register `${PUBLIC_URL}/oauth/upstream/callback/<provider>` as the redirect URL in each provider's app, with `<provider>` the lower-case name from its variables, such as `github` for `UPSTREAM_GITHUB_CLIENT_ID`.

- **HubSpot:** its revoke is not confirmed yet. Leave HubSpot disabled until its live check (below) passes. Until then, the server could record a revoke that HubSpot did not carry out.
- **Microsoft:** disconnecting deletes the server's copy of the tokens. The grant stays until the member removes it in their Microsoft account.
- **Asana:** under Manage distribution, choose "Specific workspaces" and add your workspace, or choose "Any workspace". Members of a workspace that is not covered cannot connect.
- **Box** needs a Box enterprise, and its admin creates the credentials.
- **Zoom:** an unpublished app works only for members of the Zoom account that owns it. Each member needs a Zoom Workplace Pro license or higher, with Meeting summary or Smart Recording on.
- **Dropbox:** only the app's owner can connect until you turn on "Enable additional users" for the app. That allows up to 500 users. Once 50 have connected, Dropbox gives you two weeks to get production status before it blocks new connections.

Atlassian, Notion, Linear, Airtable, Miro and monday.com need no variables. An admin registers the server as a client with them from the admin portal (dynamic client registration), then enables them.

- **Airtable** has no revoke endpoint, and neither has **Miro**'s MCP server. When a member disconnects, an admin revokes the connection, or the member's access ends, the server deletes its copy of the tokens. The grant stays at the vendor until the member removes it there.
- **monday.com:** an admin of each monday.com account must approve the connector before its members can connect.
- **Miro Enterprise:** a Miro admin must turn MCP on first.

To check a provider's app against the live vendor, build the server and run `node apps/server/scripts/upstream-live-check.mjs <provider>` with that provider's client id and secret in the environment. For a provider that registers dynamically, add `--register` instead of setting variables. The script then registers a throwaway client with the vendor and keeps it only in memory. That client registration stays at the vendor after the check. The script does not work for Microsoft, which has no MCP server of its own. The script prints a sign-in link. After you sign in, it exchanges the code, lists the MCP tools, and revokes the access it was given, where the vendor has a revoke endpoint. If the vendor issued a refresh token, it also refreshes the token once and lists the tools again before the revoke. After a confirmed revoke, it tries the newest refresh token once more and reports the vendor's error, which should be marked `dead`. Otherwise the check fails. It then sends the same revoke again and reports the HTTP status as `second_revoke_status`, for information only. By default the vendor sends the browser back to `http://127.0.0.1:8765/oauth/upstream/callback/<provider>`, and `--port` changes the port. For a vendor that refuses that address, `--paste` reads `PUBLIC_URL` from the environment and uses the redirect above, and you paste the address the browser ends on into the script. Asana needs `--paste`, because it accepts only https redirects. A vendor app you created must list the redirect you use. The link carries the client id. `--dry-run` prints the link with a placeholder client id and stops, so it needs no client variables. It never calls the vendor, so it cannot be combined with `--register`. The script prints no secrets, codes or tokens, and a failure shows only the step and an error code. The check also fails when the vendor lists no tools. If it cannot confirm that the access was revoked, it says so, and you remove the app in the vendor's account settings. That is always the case for Airtable and Miro.

#### Disconnecting and leaving

When a member disconnects, or an admin revokes a connection, the server removes its copy of the tokens first and then asks the vendor once to revoke the grant. If the vendor does not confirm, the log has `upstream: <provider> provider revoke not confirmed (<HTTP status>)`, and the grant may still exist at the vendor. The line ends in `(not sent or no answer)` instead when no request was sent or no answer came. For a vendor with no revoke endpoint, the member's `/connections` page says under the Disconnect button that the vendor keeps the access.

When a member's access ends, the server works in two steps, so that a slow vendor cannot keep anyone signed in.

1. It ends each of the leaver's connections on the server at once, without calling a vendor. A connection whose vendor has a revoke endpoint keeps its sealed tokens for step 2, and the audit log records `upstream.revoke_pending`. Any other connection is deleted and recorded as `upstream.disconnected`; that grant stays at the vendor until someone removes it there.
2. Once the directory sync has ended every leaver, it asks the vendors to revoke the waiting grants, in the background. The nightly pass (03:00 UTC) asks again for every grant still waiting. The admin portal shows a connection that still waits for its vendor as "Revoked". When a vendor confirms, or says the grant is already dead, the server deletes its copy and records `upstream.disconnected`.

A grant still waiting 7 days after the member left is asked for one last time. Then the server deletes its copy, the audit log records `upstream.revoke_abandoned` with the member and the provider, and the log has `error: upstream <provider> revoke abandoned after 7 days; remove the grant at the vendor`. Remove that grant in the vendor's own admin console.

GitHub, Slack, Zoom and Dropbox accept a revoke only with a working access token, so the server refreshes an expired one first. If that refresh gets no answer, or the pass fails before it has saved the new tokens, and a later pass finds the stored refresh token dead, the server holds nothing it can revoke with. The connection then ends at once as `upstream.revoke_abandoned`, and the log line says `its token was lost`.

While vendors answer, one pass holds up to 5 database connections, and passes can overlap. Keep `DATABASE_POOL_MAX` well above 5.

A leaver who becomes a member again connects their accounts again. Each new connection starts from the provider's default for automations.

Each directory sync also ends again any non-member who still holds a live desktop session, MCP token, model key or agent share. So a step that failed is finished by the next sync, and each time is recorded as `identity.access_ended`.

#### Refresh errors

The server refreshes a member's token when it is used within 120 seconds of its expiry. A refresh that fails without ending the grant writes one of two log lines. Each carries the provider, the HTTP status when an answer came, and a plain error code, never the vendor's response text.

- `upstream: <provider> refresh failed (<status> <code>)`: a passing failure, such as `timeout`, `network_error` or a vendor server error. The connection stays connected. The server uses the current token until it expires and tries the refresh again at the next use.
- `error: upstream <provider> refresh refused (<status> <code>); check its client id and secret`: the vendor refused the server's client or its request. The codes are `invalid_client`, `unauthorized_client`, `invalid_request`, `access_denied`, GitHub's `incorrect_client_credentials`, Slack's `invalid_client_id` and `bad_client_secret`, and `no_client` when the server has no client for that provider. Check the provider's client id and secret. For a provider that registers dynamically, that client is the one an admin registered from the portal. Members' connections stay connected, but their tools fail once the current tokens expire.

When the vendor says the grant itself has ended (`invalid_grant`, for example), neither line is written. The connection shows "Needs reconnecting" on the member's `/connections` page, and the audit log records `upstream.refresh_failed` with the provider and the code.

If one connection fails in the nightly pass, the server logs `error: upstream keep-alive <provider> <member id> <error name>` and goes on with the others.

#### File transfers

The desktop has built-in tools that move whole files. The server serves them for Google: pulling a Drive file into the workspace, pushing or uploading a local file to Drive, and creating a Gmail draft with attachments. Microsoft 365 and Slack transfers are still refused, with a message that points the agent to the organization's own tools.

The server checks each request against the policy published on the **MCP Grants** page, as if the member had called the matching tool. It uses the member's own Google connection and records the transfer in the audit log (`direct.*`).

| Transfer | Tool that decides |
|---|---|
| Pull a Drive file, or check its status | `download_file_content` on `google-drive` |
| Upload a new file, or push a copy | `create_file` on `google-drive` |
| Push over an existing file | `update_file` on `google-drive` |
| Gmail draft with attachments | `create_draft` on `google-gmail` |

- A push or a status check reads the file first, so it also needs `download_file_content`. A member who may create or update files but not download them cannot push.
- A pull takes files up to 250 MiB. Google exports Docs, Sheets, Slides and Drawings up to 10 MB.
- Uploads through the server, and Gmail attachments, take up to 4 MiB per request. The desktop sends a larger Drive upload straight to Google.
- Each request to Google has 90 seconds. On a link slower than about 1 Mbit/s, one part of a pull (8 MiB) or a large export can run out of time.
- Pushing over an existing Drive file needs full Drive access. Members who connected Google before the server asked for it must reconnect once. Until then, saving into a Drive folder that the organization's Google app did not create may be refused too; everything else works. If an admin has changed the Google scopes in the portal, add `https://www.googleapis.com/auth/drive` there first.
- A web application firewall in front of the server must let multipart POST bodies up to 4.5 MiB through on `/v1/direct-uploads/google-workspace/drive-files` and `/v1/direct-uploads/google-workspace/gmail-drafts`, and must keep the `content-length` header.

The desktop asks the member before it sends a file. The member can allow that one send. For files in the workspace folder, they can also allow the same tool and Google account for the chat, or always. "Always" lasts until the member removes it in Settings, and the desktop offers it only when the agent names the Google account. Once the desktop has read this setting, it refuses to send whenever it cannot read it again.

For larger attachments, the server has its own agent tool, `gmail_draft_with_drive_files`. It attaches up to ten Drive files, 25 MiB in all, to a new Gmail draft or a reply. The files go from Drive to Gmail through the server, so they never reach the desktop or the model. Docs, Sheets, Slides and Drawings are attached as PDF, up to 10 MB each. vMCP offers the tool as the `cowork-files` backend. Its URL is `/mcp/cowork-files` on the internal port, and its token exchange audience is `urn:open-cowork:cowork-files`. Raise its timeout in vMCP's `operational.timeouts.perWorkload`, and keep it below the timeout of the route in front of vMCP: the default of 30 seconds is too short for 25 MiB. A member needs a grant on that backend, plus `download_file_content` on `google-drive` and `create_draft` on `google-gmail`. If any file is refused, no draft is created. The tool runs only from the desktop app. The CLI, workspaces and personal agents may list it, and a call from them answers that it works only in the OpenWork desktop app. The server builds one such draft at a time; a second request is told to try again in a minute.

#### Provider variables

| Variable | Meaning |
|---|---|
| `UPSTREAM_GITHUB_CLIENT_ID`, `UPSTREAM_GITHUB_CLIENT_SECRET` | The GitHub App's client id and secret. |
| `UPSTREAM_GOOGLE_CLIENT_ID`, `UPSTREAM_GOOGLE_CLIENT_SECRET` | Google OAuth client. |
| `UPSTREAM_MICROSOFT_TENANT_ID`, `UPSTREAM_MICROSOFT_CLIENT_ID`, `UPSTREAM_MICROSOFT_CLIENT_SECRET` | Microsoft Entra app. The tenant id is a UUID, and all three are needed. |
| `UPSTREAM_SLACK_CLIENT_ID`, `UPSTREAM_SLACK_CLIENT_SECRET` | Slack app. |
| `UPSTREAM_CANVA_CLIENT_ID`, `UPSTREAM_CANVA_CLIENT_SECRET` | Canva app from the Canva Developer Portal, with Canva MCP turned on. The portal's scope list is for the Canva REST APIs, which can stay off. |
| `UPSTREAM_HUBSPOT_CLIENT_ID`, `UPSTREAM_HUBSPOT_CLIENT_SECRET` | HubSpot MCP connector, created under Development > MCP Connectors. It has no scopes to set. |
| `UPSTREAM_ASANA_CLIENT_ID`, `UPSTREAM_ASANA_CLIENT_SECRET` | Asana app of the type "MCP app", created in the Asana developer console. |
| `UPSTREAM_BOX_CLIENT_ID`, `UPSTREAM_BOX_CLIENT_SECRET` | Integration credentials that a Box admin adds to "Box MCP server" under Admin Console > Integrations. Select the access scopes `root_readwrite` and `ai.readwrite` there. |
| `UPSTREAM_ZOOM_CLIENT_ID`, `UPSTREAM_ZOOM_CLIENT_SECRET` | General app from the Zoom App Marketplace. Add the scopes shown under **Edit scopes** for Zoom in the admin portal to the app. |
| `UPSTREAM_DROPBOX_CLIENT_ID`, `UPSTREAM_DROPBOX_CLIENT_SECRET` | Dropbox app from the Dropbox App Console, with Scoped access and Full Dropbox access. Turn on the eight scopes shown under **Edit scopes** for Dropbox in the admin portal. |

### Models (CLIProxyAPI)

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `CPA_MANAGEMENT_KEY` | Turns models on | | CLIProxyAPI management key. |
| `CPA_BASE_URL` | No | CLIProxyAPI's in-cluster Service URL | CLIProxyAPI's base URL. Plain `http` is allowed. |
| `OCW_D7_DECISION` | No | | While unset, at most five users can hold an active model key. Any value that is not blank lifts the cap. |
| `CPA_USER_KEY_ROUTE` | No | | A cpa-key-billing route id. When set, every model key is bound to that route and to no other, and a key that cannot be bound is taken back out of CLIProxyAPI. A wrong or deleted route id takes every model key out until it is fixed or the variable is cleared; the log says `unrouted, removed`. Clear the variable before deleting the route. While unset, open-cowork makes no route calls; bindings already made stay until the route is changed or deleted. |
| `CPA_SERVICE_KEY_ROUTE` | No | | A cpa-key-billing route id for every CLIProxyAPI access key that is not a model key. Each reconcile pass syncs such keys to the plugin and adds this route to each one, keeping its other routes and rules, so a key added later is covered within one pass. No such key can be left out. A key the plugin cannot bind stays in place and is logged as `service key <first 12 characters of its caller scope> unrouted`. Must differ from `CPA_USER_KEY_ROUTE`. While unset, open-cowork makes no route calls for these keys. |

The server labels each model key in the billing plugin with its owner's email, or with the user id when the email is blank or longer than 64 characters. The plugin's key list then shows whose key each one is. Those emails are stored by the plugin.

### Workspaces

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `WORKSPACES_ENABLED` | Turns workspaces on | | Only the exact value `true` turns workspaces on. Any other value leaves them off, with no error. |
| `WORKSPACE_IMAGE` | With workspaces | | The workspace image. |
| `WORKSPACE_OIDC_CLIENT_ID` | With workspaces | | The second Pocket ID client, which guards workspace hosts. |
| `WORKSPACE_NAMESPACE` | No | `workspaces` | Namespace of the workspace pods. |
| `WORKSPACE_IDLE_MINUTES` | No | `30` | Default idle time before a workspace is suspended, 5 to 1440. The workspace image does not report open tabs, so the server waits four times this long, 2 hours by default. |
| `WORKSPACE_MAX_RUNNING` | No | `3` | Workspaces running at once, at least 1. |
| `WORKSPACE_STORAGE` | No | `10Gi` | Size of a new workspace's volume (`Mi`, `Gi` or `Ti`). |
| `WORKSPACE_ANALYTICS_POSTHOG_KEY`, `WORKSPACE_ANALYTICS_POSTHOG_HOST` | No | | Your own PostHog project for the workspace UI. Set both or neither. The key is `phc_` and at least 20 letters or digits. The host is an `https` URL. Upstream OpenWork's own key is refused. |
| `WORKSPACE_CONNECT_FENCE` | No | `false` | One of `1`, `true`, `0` or `false`; any other value refuses startup. `true` or `1` adds a `connect-src` policy to workspace pages. With PostHog set, its host must then be an `https` URL whose host is a plain DNS name, with an optional port. |
| `WORKSPACE_TOOLS` | No | `false` | One of `1`, `true`, `0` or `false`; any other value refuses startup. `true` or `1` adds five tools to the `member-tools` backend that let a member's desktop agent run commands and read and write files in that member's own workspace. Needs workspaces and `MCP_EXCHANGE_CLIENT_SECRET`. |
| `DESKTOP_RUNNERS` | No | `false` | One of `1`, `true`, `0` or `false`; any other value refuses startup. `true` or `1` lets a member's desktop agent start tasks on that member's other computers. Needs workspaces, models and `MCP_EXCHANGE_CLIENT_SECRET`, as cloud chats do. See [Tasks on a member's own computers](#tasks-on-a-members-own-computers). |
| `COMPUTERS` | No | `false` | One of `1`, `true`, `0` or `false`; any other value refuses startup. `true` or `1` lets a member's desktop chat use file and shell tools on that member's other Macs. Needs `DESKTOP_RUNNERS`; without it, `COMPUTERS` has no effect. See [Using your other Macs](#using-your-other-macs). |
| `DESKTOP_AUTOMATIONS` | No | `false` | One of `1`, `true`, `0` or `false`; any other value refuses startup. `true` or `1` lets a member schedule automations that run on their own computer. Needs `DESKTOP_RUNNERS` and automations; if either is off, it has no effect. See [Automations on a member's computer](#automations-on-a-members-computer). |
| `WORKSPACE_SKILLS_REPO`, `WORKSPACE_SKILLS_COMMIT` | No | | An `https` git repository of organization skills, with no port, credentials, query or fragment, and a full 40-character commit, fetched at each workspace start. Set both or neither. The server also serves the same skills to the desktop agent through the organization's cloud tools, and the repository's [organization agents](#organization-agents) to desktops, workspaces and the CLI (see [Desktop users](#desktop-users)). |
| `WORKSPACE_SKILLS_PATH` | No | `skills` | Folder of the skills inside that repository. |

### Automations

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `OCW_AUTOMATION_IMAGE` | Turns automations on | | The image each CronJob runs, pinned by digest (`…@sha256:<64 hex>`). |
| `OCW_AUTOMATION_NAMESPACE` | No | `automations` | Namespace of the CronJobs. |
| `OCW_AUTOMATION_LIMIT_PER_USER` | No | `10` | The most automations one member may have, not counting archived ones, before a create or restore is refused. A create is also refused once a member owns twice this number, archived automations included. An administrator deletes archived ones in the portal. Automations an administrator creates are not limited. `0` stops members creating or restoring automations. |
| `OCW_AGENT_LIMIT_PER_USER` | No | `5` | The most personal agents one member may have. A create is also refused once a member owns twice this number, deleted agents included. `0` turns off creating agents. |

When automations are on, members manage their own automations from the desktop app or their browser workspace. A schedule runs daily, weekly or every few hours. When a member archives an automation, it is paused. An administrator deletes it in the portal.

The browser workspace differs from the desktop in two ways:

- An automation created there uses the default model set in Org config. With none set, the create is refused with a message that says so. Editing an automation there keeps the model it already has, unless the organization no longer offers that model: then saving switches it to the default, and is refused when none is set.
- A routine that belongs to a personal agent can be run or paused there, not edited, switched on, archived or restored.

To turn automations off, pause every automation in the admin portal first, then unset `OCW_AUTOMATION_IMAGE`. Unsetting it alone leaves the existing schedules in the cluster running. Automations on a member's computer stop with it.

#### Personal agents

Personal agents are on whenever automations are. The desktop and the browser workspace show their Agents section only then. In the desktop app, a member creates an agent, chats with it, and gives it routines. A routine is one of the member's automations, linked to the agent.

- Each chat reply runs as a short job in the automations namespace. A reply that has not finished within 15 minutes fails.
- The messages and replies of each person's chat with an agent are kept in the server's database. The agent's own session for that chat, which is what it remembers, is on a small volume in the automations namespace. The volume needs the workspace storage class, and the server's role there must be allowed to create, read and delete volume claims.
- An agent cannot change itself. It proposes a new routine, a paused routine or a new job description, and its owner approves or denies it. In a chat with someone the agent is shared with, that person answers first.
- In its chat, an agent can use the organization tools that automations of the person it chats with can use, web search, web pages, and its own tools for proposing changes. It can also run short scripts that call those same tools and make web requests. It has no shell, no files and no subagents there. It reads organization skills through the organization tools, and has none of OpenCode's own skills. A scheduled run, and the owner's own Run now, keep the tools that every automation has, the shell and files included.
- In an agent's name, job description, routine names and notes, the opening brace of `{env:` and `{file:` reaches the model as `(`.
- Agents use the default model set in Org config. With none set, or one the organization does not offer, an agent says so in its reply.
- An agent has memory notes, at most 20,000 characters. Its owner and managers edit them in the agent's panel. The agent can ask to add a note, which is approved or denied like any other proposal. All of the notes are part of every reply's prompt, so they count toward the model budget of the person in the chat and, in the owner's chat, toward the agent's budget too: a full memory of English text is about 5,000 tokens on each model request, about as much again as the agent's fixed prompt. Keep notes short and delete the ones that no longer matter. When the memory is full the agent says so, and a note waiting for approval can be approved once there is room. A very long job description and very long notes in a script such as Chinese or Japanese can together be more than one reply can carry; the oldest notes, or a single paragraph that does not fit, are then left out of that reply. Scheduled runs, and the owner's own Run now, do not use the notes. A manager's or collaborator's Run now does, because it runs in their chat. A `Never:` line works only in the job description, not in a note. Duplicating an agent copies its job, tool settings, skill switches, budget and notes, and not its routines or conversation; tell the copy in its chat what to run. At the agent limit the desktop says only that it couldn't duplicate the agent.
- The agent's own computer is not available.

In the browser workspace, a member can chat with their agents, send images, run a routine now, and see an agent's runs, notes, tools and pending proposals. Everything that creates, changes, shares or approves is done in the desktop app. The browser workspace runs content that agents write, so an approval given there would not prove that the member gave it. The page differs from the desktop app there:

- Starting, duplicating, renaming, deleting and sharing an agent are not shown. An agent's schedule, budget, and tool and skill settings are shown but locked. To pause a routine, use the Automations page.
- A pending proposal reads "Waiting for" the owner "to approve", with no buttons, to the owner too. When the answer is the member's to give, the card adds that they approve or deny it in the desktop app. In the chat of an agent that someone shared with them, the card says that it needs their answer first; the owner's comes after.
- The notes say that only the owner and managers can edit them, to the owner too.

An agent's owner sets a monthly budget and a tool policy in the agent's settings in the desktop. The server enforces both.

The monthly budget works as follows:

- The server counts an agent's spend from the model requests that its routines and its replies to its owner make. The month is the calendar month in UTC.
- An agent at or over its budget answers each of its owner's messages with a note that it has reached its monthly budget. The server stops a reply that is still running, keeps what the agent had written, and adds the budget note after it. A reply that finished as the agent crossed the budget is kept.
- The agent's routines show as paused, and the server suspends their schedules. The server checks every 10 minutes, so a routine resumes within 10 minutes of the new month or of a raised budget. A run that was due more than 5 minutes before the routine resumes is skipped.
- Only the owner sets the budget. There is no administrator or organization cap on an agent in this version, and the portal has no view of agent spend. The member's own model budget still applies as a second limit.
- A request to a model that has no price adds nothing to the agent's spend.
- A routine run that is already running when the agent reaches its budget finishes, up to its deadline, and its spend still counts. A run that is due before the next check can still start.

The tool policy works as follows:

- The agent's tools panel lists the connectors that the person looking at it can reach through the agent, with their tools. The owner blocks one tool or a whole connector there. A manager's change waits for the owner. "Ask" acts as a block. "Allow" does not give an agent a tool that automations cannot use.
- A change applies to the agent's next tool call. vMCP does not restart.
- Publish again after you add an MCP backend. An owner cannot block a backend as a whole when it was added after the last publish. Its tools can still be blocked one by one.
- A `Never:` line in the agent's job description blocks a whole connector when the first word of an entry is that connector's name.

Skill switches work as follows:

- The agent's tools panel also lists every organization skill, each with a switch. The list is empty unless workspaces and MCP tools are both on, as for [organization skills on desktops](#desktop-users).
- The owner or a manager turns a skill off or on for the agent. The change applies at once, a manager's too. It does not wait for the owner.
- Every skill starts on. A skill added to the repository later is on for every agent. Duplicating an agent copies its switches.
- A switch reaches the agent's next reply in every person's chat. It reaches a routine within 10 minutes. A run that starts before then still has the old setting.
- With a skill off, the agent does not find it when it lists or searches skills, and a request to read it is refused with a note that the skill is turned off for this agent.
- A switch guides the agent. It protects no secret. Every member can read every organization skill anyway, so never put a secret in a skill.
- A routine can run shell commands, so a routine that goes looking can still get the text of a skill that is off. A chat has no shell.
- A routine can still see the name of a skill that is off in the tools server's raw list of resources.

Images in the chat work as follows:

- Anyone who chats with an agent can add images to a message: at most four per message, each at most 5 MiB, as PNG, JPEG, GIF or WebP. The server judges the type by the file's first bytes and refuses anything else. A message can be images alone.
- One person can send at most 20 messages with images in 10 minutes, over all their chats. The server refuses the next one. The desktop does not say why. It shows "Couldn't confirm your message was sent. You can try sending it again." and keeps the text and the images in the message box, so the person can send them again a few minutes later.
- Any proxy or web application firewall in front of the server must let request bodies of up to 7 MiB through on `POST /v1/personal-agents/<id>/standing-chat/images`, and must keep the `content-length` header.
- Routines take no images. When a manager or collaborator uses Run now, the routine runs in their own chat. No image is attached to that run, but the chat's earlier images go to the model with it.
- A copy of each sent image also stays in the agent's session on the chat's volume. The agent stores a large image at a smaller size.
- The agent sees up to 16 of the chat's newest images with every later message. They are sent to the model again each time and count toward usage.
- Older images leave the session at the next reply, together with the other images of the same message. The message's text stays, and the agent is told how many images were removed. The person still sees them in the chat.
- The default model set in Org config must accept images. If it does not, the reply to a message with an image says "I couldn't use an image in this chat. The model I run on may not accept images. Try again without an image and I'll answer." Text the agent wrote before that is kept. The chat keeps working: later messages are answered without the images until the person sends a new image, which gets a fresh try without the older images. From then on the agent no longer sees the images that the chat had before that one. After you change the default model to one that takes no images, the next message in a chat that already has an image gets that reply once.
- An image the agent cannot open gets "I couldn't open that image. It may be damaged. Try another copy."
- Images are kept in the server's database, so they are in its backups. Allow up to 20 MiB for one message and about 1 GiB for one chat (212 images of 5 MiB: 50 messages of four, and 12 that were not sent).
- A person's images stay with their own chat. Nobody else sees them in the app, the owner included. They stay after that person's access ends, as the chat does.
- The server deletes a message's images from its database once the chat has 50 newer messages. The message stays. Images that were attached and never sent are kept up to the newest 12 per chat. An administrator who removes the agent for good removes every image with it.
- For a reply, the images pass through Secrets in the automations namespace, in pieces of at most 1 MB, so one message can make up to 24 Secrets. They belong to the reply's job and go when the server has read the reply and deleted the job, normally a little after the reply ends. If the server never does, the cluster deletes the finished job and its Secrets after one day. Anyone who can read Secrets in that namespace can read the images in that time.
- A reply with images has a memory limit of 1536Mi, against 1Gi for other replies. A memory quota on the automations namespace must leave room for that, and a quota on the number of Secrets for the pieces.

An agent's owner shares it with other members from the agent's panel in the desktop, each as a manager or a collaborator. Sharing works as follows:

- The owner changes everything about the agent. Only the owner sets the budget, deletes the agent, chooses a routine's model, and adds, changes or removes a manager.
- A manager chats with the agent, renames it, edits its memory notes, switches its skills, and adds or removes collaborators. A manager's change to the job description, the tool settings or a routine waits for the owner, who approves or denies it.
- A collaborator chats with the agent and reads its settings and memory notes. A collaborator changes nothing.
- An agent is shared with at most 50 people. A member appears in the list of people to share with only when they have a name in Pocket ID. To fill that list, the server sends every member's name and email address to any signed-in member whenever personal agents are on, except in the browser workspace. The desktop shows only the names.
- Each person has a private chat with the agent. The app shows it to nobody else, the owner included. Someone with access to the server's database or its backups can read it.
- A reply in a person's chat runs on that person's own connections, model key and model budget, with the tools that person's automations can reach, less the ones the agent's tool policy blocks. Its spend does not count toward the agent's monthly budget, and that budget never stops it. Only the owner sees the agent's spend and budget.
- What the agent proposes in a manager's or collaborator's chat goes to that person first. If they approve it, it goes to the owner, who decides. Until then the owner does not see it. One person can have 10 open changes per agent, counting the ones that still wait for their own approval.
- Routines stay with the owner. A scheduled run uses the owner's connections, model key and budget.
- When a manager or collaborator presses Run on a routine, the routine's instructions run as a message in their own chat, on their own accounts, with the default model and only the tools a chat has. It does not appear among the routine's runs, and it is refused while three automation runs or chat replies, from any member, are running. The owner's Run now is refused then too.
- A manager or collaborator sees the results of the scheduled runs that started after they got access. They do not see earlier runs, runs the owner started by hand, or the output of a failed run. A result is the end of what the run printed, at most 500 lines and 20,000 characters, so it can hold anything the routine read from the owner's accounts. The cluster keeps each routine's last three successful runs.
- Everyone the agent is shared with reads its memory notes. Keep out of the notes what not all of them should read.
- Use an agent only from people you trust. Its owner writes or approves the job description and the routines, its owner and managers write the notes, and all of that text steers replies that run on your accounts. A reply can act through your connections and can send what it reads to the web.
- Removing a person ends their access at once. The server stops a reply of theirs that is still running and deletes the Secret that holds their model key. Their chat is kept. Sharing with them again brings the chat back, and they see scheduled results from the new date only.
- A member who leaves the organization loses every agent shared with them. If they return, the owner shares again. When the owner leaves, the agent disappears for everyone else. The server stops every reply that is still running and deletes every person's Secret for that agent, which holds their model key. When the owner returns, the agent, its sharing and everyone's chat return too.
- A copy that a manager or collaborator makes with Duplicate is their own agent and has no budget.
- Each person's chat is on its own 1 GiB volume claim in the automations namespace, created at their first message. Size the namespace's storage quota for the agents plus the people they are shared with.

These limits are known and not fixed:

- In a scheduled run, or the owner's own Run now, a program that the agent runs can read the job's model key and call the model without the agent's tag. That spend counts toward the member's own model budget, not toward the agent's budget.
- An MCP session that is already open keeps a blocked tool in its tool list until the client reconnects. vMCP refuses a call to that tool at once.
- vMCP refuses a blocked call with HTTP 403, not with a tool error.
- A dry run on the **MCP Grants** page does not show an agent's blocks.
- A budget never stops an agent that uses only models with no price, because their requests add nothing to its spend.
- Blocking a whole connector also hides some tools of another connector from the agent: those whose connector name starts with the blocked name followed by `_`. A `.` in a connector name counts as `_` here, so blocking `a.b` also hides the tools of `a_b`. vMCP still allows calls to those tools. This only narrows what the agent sees.

Deleting an agent in the desktop stops its running replies and deletes every person's Secret for it, which holds their model key. It keeps the agent's volumes, and removing a person keeps theirs, so the namespace's storage quota fills with deleted agents and removed people. An administrator lists every agent with `GET /api/admin/personal-agents` and removes a deleted one with `DELETE /api/admin/personal-agents/<id>`, using an admin session. Removal deletes the agent's routines, its rows and every person's volume, and every chat with it is gone for good. The volume of a removed person, or of a member who left, is freed only when the agent itself is deleted and removed this way. There is no portal page for this yet. Removing the automations namespace, for example by turning automations off in the cluster's configuration, deletes every agent's session, so the agents forget their chats. The messages stay in the server's database until the agent is removed.

### Desktop branding

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `DESKTOP_BRAND_ACCENT` | No | | The desktop app's accent colour, one of `blue`, `crimson`, `cyan`, `gold`, `grass`, `green`, `indigo`, `iris`, `jade`, `lime`, `mint`, `orange`, `pink`, `plum`, `purple`, `red`, `ruby`, `sky`, `teal`, `tomato`, `violet` or `yellow`. Any other value refuses startup. |
| `DESKTOP_BRAND_LOGO_FILE` | No | | Absolute path to the organization's logo, ending `.png` or `.svg`, at most 256 KiB. The server serves it at `${PUBLIC_URL}/v1/brand/logo` and the desktop app shows it. While the file is missing, unreadable or too large, that address answers 404. |

## Which features are on

| Feature | Switched on by | Also needs |
|---|---|---|
| MCP tools | `MCP_INTROSPECTION_CLIENT_SECRET` | The server running in the cluster. Without it the policy routes answer 503. |
| Upstream token exchange | `MCP_EXCHANGE_CLIENT_SECRET` | MCP on. |
| Desktop notifications | `MCP_EXCHANGE_CLIENT_SECRET` | MCP on, the vMCP `member-tools` entry, and a grant for `member-tools`. |
| Artifacts | `MCP_EXCHANGE_CLIENT_SECRET` | MCP on, the vMCP `member-tools` entry, and a grant for `member-tools`. |
| Live artifacts | The same as Artifacts | One policy publish after the update, and a grant for each tool a page calls. See [Live artifacts](#live-artifacts). |
| App pages in the desktop app and the browser workspace | `MCP_APP_RESOURCES` | MCP on, the patched vMCP image, a policy publish, and a grant for the backend's tools. Desktops also need activation. |
| Connect card in the desktop chat | `MCP_EXCHANGE_CLIENT_SECRET` | MCP on, a token exchange on the vMCP helper entry, and a grant for the service. See [Desktop users](#desktop-users). |
| Organization skills | `WORKSPACE_SKILLS_REPO` and `WORKSPACE_SKILLS_COMMIT` | Workspaces on. Desktops also need MCP on. See [Desktop users](#desktop-users). |
| Members' own skills | `MEMBER_SKILLS` | MCP on, `MCP_EXCHANGE_CLIENT_SECRET`, and a token exchange on the vMCP helper entry. Sharing also needs workspaces on and `WORKSPACE_SKILLS_REPO`. See [Members' own skills](#members-own-skills). |
| Workspace tools from the desktop | `WORKSPACE_TOOLS` | Workspaces on, MCP on, `MCP_EXCHANGE_CLIENT_SECRET`, the vMCP `member-tools` entry, a grant for each tool by name, and an `ask` rule in the org config for the two write tools. |
| Models and budgets | `CPA_MANAGEMENT_KEY` | A default budget, or one for each member who should have a model key. |
| Usage reset requests | Models and budgets on | A default budget or a member's override, so members have limits that can run out. It has no switch of its own. |
| Workspaces | `WORKSPACES_ENABLED=true` | Models on, `WORKSPACE_IMAGE`, `WORKSPACE_OIDC_CLIENT_ID`, the `ws-oidc` Secret, the cluster pieces in the table at the top, and the server running in the cluster. |
| Cloud chats | Workspaces, models and `MCP_EXCHANGE_CLIENT_SECRET` all on | A default model in Org config. See [Cloud chats](#cloud-chats). |
| Tasks on a member's own computers | `DESKTOP_RUNNERS` | Workspaces, models and `MCP_EXCHANGE_CLIENT_SECRET` on, the vMCP `remote-session` entry with a longer timeout, a grant for `remote-session`, and the owner's choice on each computer. See [Tasks on a member's own computers](#tasks-on-a-members-own-computers). |
| Computers (a member's own Macs) | `COMPUTERS` | `DESKTOP_RUNNERS` on. On each Mac to be used from another, the member turns sharing on, picks the folders and allows the other Mac in Settings › Devices. See [Using your other Macs](#using-your-other-macs). |
| Automations | `OCW_AUTOMATION_IMAGE` | MCP and models on, a `gvisor` RuntimeClass, and the server running in the cluster. |
| Automations on a member's computer | `DESKTOP_AUTOMATIONS` | Automations and `DESKTOP_RUNNERS` on, and OpenWork 0.18.84 or later on the members' computers. See [Automations on a member's computer](#automations-on-a-members-computer). |
| Personal agents | Automations on | The `local-path-workspaces` storage class, a node labelled `open-cowork.dev/workspace-node=true`, and the volume claim permissions in [Personal agents](#personal-agents). |

The server logs a line at startup for a feature that is configured but cannot run, such as `automations: off, needs the MCP and model (CPA) config`.

## Coding in a workspace

A member can ask the agent in their browser workspace to change a GitHub repository. The agent loads the repository into the workspace, makes and tests the change there, and opens a pull request in the member's own GitHub name. The workspace holds no Git credential. The files go through the organization's GitHub tools.

To set it up:

1. Turn on the GitHub provider (see [Upstream connections](#upstream-connections)) and install its GitHub App on the repositories members may change. The App needs read and write access to contents and pull requests.
2. On the **MCP Grants** page, permit six tools of the `github` backend by name for the `workspace` client: `get_repository_tree`, `get_file_contents`, `create_branch`, `push_files`, `delete_file` and `create_pull_request`. Remove any permit for the whole `github` backend that covers workspaces, because it allows every GitHub tool that writes. If desktops or the CLI relied on that permit, add it again for those clients.
3. Publish the policy. Each member connects GitHub on their connections page.

A workspace asks the member before every GitHub tool that is not named like a read (such as `get_…`, `list_…` or `search_…`), whichever grants exist. There is nothing to turn on, and there is no "Always allow" for these tools.

**The prompt guides the agent. It is not a security boundary.** A command that runs in the workspace, such as a repository's own test script, can use the member's granted GitHub tools without a prompt. The grants, the repositories the App is installed on and your branch rules are the hard limits. If a repository deploys from its main branch, protect that branch with a rule that requires a pull request.

What it does not do:

- A loaded repository has no Git history, submodules, symbolic links or Git LFS content. A public repository can also be cloned with `git clone`.
- Images and other binary files are not loaded. The agent names them, and a push leaves them as they are on GitHub.
- One load takes at most 1,000 files. GitHub limits how fast they can be read: 412 files took about 100 seconds in a test. A larger repository can be loaded one folder at a time, unless it is so large that GitHub cannot list it whole.
- It pushes UTF-8 text files up to 1 MB. It refuses new or changed executable, binary and linked files, and says which.
- It refuses to push over a file that changed on GitHub after the load. The check runs before the member is asked to approve the push. When the agent adds commits to an existing pull request, a commit that someone else makes to that branch while the question waits can be overwritten.
- It refuses a new file under a path where GitHub has a file, link or submodule, and a file in place of a folder. Changing a file into a folder, or the reverse, takes two pull requests.
- It refuses a branch that lacks what the same loaded folder pushed before. For a second, separate pull request the agent loads the repository again.
- Edits arrive as one commit, and each deleted file as one more.
- A change under `.github/workflows` needs the App's Workflows permission.
- In a cloud chat or cloud task, a request nobody answers is declined after 30 minutes.

## Cloud chats

In the desktop app, a member starts a cloud chat from **New session** by choosing **Run in Cloud**. The chat starts the member's own workspace and runs there, so it keeps working after the desktop app closes.

OpenWork 0.18.84 has no list of earlier cloud chats in the desktop app. Members find them in their browser workspace, linked from the server's `/home` page. A chat appears there once its first message is delivered. Members can read it there and continue it. A desktop window that already has the chat open may not show those turns until the chat is opened again. The browser workspace has other sessions too, including tasks an agent started there.

While cloud chats are on, OpenWork 0.18.84 also lets an HTML page previewed in the desktop's file panel load other text files from the same workspace. A page from an untrusted source could read such a file and send its contents out. Tell members not to preview HTML files they do not trust. The server cannot turn this off separately.

## Cloud chat files

A member can attach up to 20 files, 20 MiB in all, to a cloud chat message from the desktop app. Files attached as a folder arrive under their own names, without the folder, so two files with the same name look alike to the model. Any proxy or web application firewall in front of the server must allow request bodies up to 29 MiB on `POST /v1/remote-sessions/send`, and must keep the `content-length` header. The server answers 413 to a larger body and 411 to a body without a length. On every other path it answers 411 only when a body without a length is over 64 KiB. A large send has 120 seconds to arrive, so set the proxy's request timeout no lower.

The server handles one transfer over 8 MiB, or one download, at a time. Another member's large send or download is told to try again in a moment. Give the server container at least 512 MiB of memory: one 20 MiB send has been measured at up to 390 MiB.

## Tasks on a member's own computers

With `DESKTOP_RUNNERS` on, a member's agent in the OpenWork desktop app can start a task on another computer of the same member and follow it from there. It is off by default.

Each signed-in desktop app connects to the server and shows its owner a card that asks whether other devices may start tasks on it. Until the owner chooses "Allow starting tasks", no task reaches that computer. The member gets a notice for each newly connected computer.

To set it up:

1. Give vMCP an entry named exactly `remote-session`, if it has none yet. Its URL is `/mcp/remote-session` on the internal port, and its token exchange audience is `urn:open-cowork:remote-session`. Members need a grant for it. The same entry and grant also let an agent start tasks in the member's own workspace.
2. Set that entry to 45 seconds in vMCP's `operational.timeouts.perWorkload`, and keep it below the timeout of the route in front of vMCP. The server waits up to 30 seconds for a computer to answer. With vMCP's default of 30 seconds, the agent gets a bare timeout error instead of the server's explanation.
3. Let `GET /v1/automation-runners/events` stay open past the usual request timeout on the public route, and pass each event on at once. Without it a new task can wait up to a minute, and a request to stop a task can expire before the computer sees it.
4. Keep the `content-length` header on the computers' requests. The server answers 411 to a body over 64 KiB without one, and a long answer from a computer can be larger.
5. Set `DESKTOP_RUNNERS` to `true`.

How it works for members:

- The other computer needs OpenWork open and signed in, with at least one workspace and one of the organization's models.
- The agent lists the member's computers with the `computers` tool and names one when it starts a task. A computer can't start a task on itself. No one can start a task on another member's computer, administrators included.
- **A task runs with that computer's own tools and settings. The server adds no sandbox.** A tool that asks before use asks there too. An agent in another chat can answer a task's questions, but it can never answer a permission. A person does that, at the computer or in the OpenWork app.
- A task that waits for an answer waits until someone answers or stops it. It is not declined after 30 minutes, as a cloud task is.
- A member can start at most 5 of these tasks a minute and 100 a day, and send 60 follow-up requests a minute. Tasks on computers, tasks in the workspace and cloud chats share one limit of 5 open at a time. At most 5 tasks and follow-up requests can wait for one computer. Neither limit refuses a stop, so an agent's other requests can't block one. A waiting stop does take one of those 5 places. Stops have their own limit, 60 a minute for each task. A task that no computer picks up within 10 minutes ends.
- When the member signs out on a computer, its tasks can no longer be read, continued or stopped from another device, even after they sign in there again.

What the server keeps: a task's title and state, a short preview of its last answer, its latest step, any question or permission it waits on, any error message from the computer, and the computer's name. For each computer it keeps the name, platform and OpenWork version, and the names and models of its workspaces. None of this is deleted automatically. Unless the agent names a task, its title is the first line of the prompt. The server holds the rest of a prompt only until the computer confirms it or it expires. It never stores the transcript. The audit log records every computer that connects or is disconnected, each token it gets, each change of the owner's choice, and every task, message, stop and answer. For these tasks it holds a hash of the prompt, never its text.

To stop one computer from taking tasks, its owner chooses "Keep it off" on that card, or "Nothing" later under Settings › Devices, or starts OpenWork with `OPENWORK_AUTOMATION_RUNNER=off`. With that variable the computer can still show as connected from time to time, and a task sent to it ends after 10 minutes without starting. To stop all of them, unset `DESKTOP_RUNNERS`: every computer disconnects within about a minute. **None of these is a way to stop a running task.** After "Nothing", or with `DESKTOP_RUNNERS` unset, a running task goes on at its computer and can no longer be followed or stopped from another device. Stop the task first, or stop it at that computer.

If `COWORK_ORG_ID` is longer than 43 characters, or shorter with a long `PUBLIC_URL`, a computer may fail to connect when its member signs in again there while the earlier sign-in is still active. It connects once the earlier sign-in has ended.

## Using your other Macs

With `COMPUTERS` and `DESKTOP_RUNNERS` on, a member's chat in the OpenWork desktop app can run shell commands and read, search and change files on another Mac of the same member. The chat stays on the first Mac. The server passes each request on and returns its result. It is off by default.

This is separate from [tasks on a member's own computers](#tasks-on-a-members-own-computers). A task is a whole agent session that runs on the other computer with that computer's own tools. Here only single requests run there, in a sandbox.

To set it up:

1. Set up `DESKTOP_RUNNERS` first, as described in the section above.
2. Let `GET /v1/computer-runners/commands` and `GET /v1/computer-sources/commands/*` stay open for at least 30 seconds on the public route. The server holds each for up to 25 seconds while it waits.
3. Set `COMPUTERS` to `true`.
4. On each Mac, restart OpenWork.
5. On the Mac to be used, open Settings › Devices and turn on "Let my other computers run code here (in the sandbox)". Share one or more folders, and allow the other Mac.
6. On the other Mac, start a chat and pick the shared Mac under "Run this chat on".

What members need to know:

- Both Macs must be signed in to the same account, with OpenWork open. No one can use another member's Mac, administrators included.
- The Mac that runs the requests must be a physical Mac with Apple silicon. A virtual Mac can't start the sandbox. The server refuses Linux and Windows computers in this role, even where OpenWork offers the sharing switch, because its check for key folders knows only the Mac's. Each request runs there in a sandbox that has no network and sees only the shared folders.
- The Mac that runs a request does not ask first. Any question appears in the chat that sends the request, and not every command asks.
- Each shared folder is read-only until its owner sets it to "Can edit". **A file changed in an editable folder can hold code that your Mac runs later, such as a git hook or a build script.** Share a folder for editing only if you would let that chat change anything in it.
- Do not share folders that hold keys or passwords. The server refuses every request to a Mac that shares `.ssh`, `.aws`, `.gnupg` or `Library/Keychains`, a folder inside one of them, or a whole home or `Library` folder. It looks only at the folder's path, so it does not notice keys kept anywhere else, such as a `.ssh` folder inside a shared backup.
- You can't stop a request on another Mac from the chat that sent it. An ordinary request ends within about two minutes.
- About every 30 minutes a Mac renews its connection, which cuts off a request that is running there. The chat then says that it couldn't tell whether the request finished. Check the file or folder before you run it again.
- An agent can also start a background job, such as a long build, which can run for up to about 30 minutes after its request ends. A background job has no network and sees only the folders that Mac shares. Removing the Mac that started it does not stop it. To stop it, turn off sharing in Settings › Devices on the Mac that runs it.
- A member can send 60 requests a minute and 3,000 in 24 hours. At most 5 can wait for one Mac, and a request that the Mac does not pick up within 30 seconds ends without running.
- A member can have 20 computers in the list. Another one does not appear until one is removed.

Two controls in Settings › Devices cut a Mac off, and neither is a lasting ban:

- **Remove** ends the Mac's connection. If OpenWork is still signed in there, the Mac comes back within about 5 minutes as a new computer, and the member gets a new notice. It can't use another Mac until that Mac allows it again. Its own sharing stays on, so the Macs it allows can use it again. To stop that, turn off sharing on that Mac.
- **Disconnect** also signs the Mac out. It works only from another computer. If someone signs in to the same account on that Mac again, it gets back the access it had. To take that away too, turn the Mac off in the sharing settings of each Mac that allowed it.

After either one, open [tasks](#tasks-on-a-members-own-computers) on that Mac can no longer be followed or stopped from another device. Stop them first.

If a Mac can't read its own hardware id, the server can't recognize it after a new sign-in, and refuses it without a message in the app. Remove that Mac in Settings › Devices, and it comes back as a new computer.

Some controls in the desktop app do nothing on this server:

- The "Workbot" and "Cloud chats" switches in Settings › Devices. Only a member's own computers can be allowed.
- The computer picker of a cloud chat. A cloud chat runs in the member's workspace and can't use a Mac.
- "Add a computer", which is for virtual computers. It answers that this is not available.

What the server keeps: each Mac's name, platform, OpenWork version and a hash of its hardware id, the folders it shares, and which Macs it allows. It holds a request until the Mac picks it up, and the result until the chat has read it. Both are deleted after about 15 minutes in any case. The record of a Mac itself is not deleted automatically, not even when the Mac is removed. Removing it deletes what it shared and which Macs it allowed. The audit log records every Mac that is added, renamed, disconnected or removed, and each change of what it shares. For each request it passes on, it records both Macs, a hash and the size of the request, how it ended, and the exit code and size of the output. A request that the server refuses at once is not recorded. The log never holds the command, its output, file content or a folder's path.

To turn the feature off, unset `COMPUTERS`. New requests are refused at once, and each Mac stops taking them within about 5 minutes. A request or background job that is already running may finish on its Mac or be cut off partway. Either way the chat does not get the result.

## Automations on a member's computer

With `DESKTOP_AUTOMATIONS`, `DESKTOP_RUNNERS` and automations on, a member can schedule an automation in the OpenWork desktop app that runs on that computer, with its files and that member's own tools. It is off by default. Turn on `DESKTOP_RUNNERS` first, as described in [Tasks on a member's own computers](#tasks-on-a-members-own-computers). Members need OpenWork 0.18.84 or later: version 0.18.82 ends a run when it fails to read its chat once.

**A run has that person's full rights on that computer, and no one may be watching.** Two controls hold for it, and both cover only the organization's tools. The grants on the **MCP Grants** page decide which ones it can use, and it counts there as the desktop app: grants and blocks for the "automation" client, the automation allow-list and a member's "Automations may use it" choice do not apply to it. An "ask before use" entry in the org config makes one wait for the member: set it for tools that send, publish or delete, and publish the config. The desktop app applies it the next time it starts (see [Tool approvals](#tool-approvals)). **Nothing on the server makes a run ask before it uses the shell, changes or deletes files, or uses tools the member added to that computer.**

What members need to know:

- An automation runs only on the computer it was made on, with OpenWork open and signed in. It can be changed, turned on or started only there. Any of the member's devices can pause it, cancel a run, archive it or move it to the cloud. On a new computer, or after OpenWork's data on that computer was deleted, create it again.
- After creating one, press "Run now" once while you are at the computer, and answer what its tools ask. Write the instructions for a run that may start late.
- A tool that asks before use waits at that computer. If no one answers, the run fails at its limit of 60 minutes.
- If the computer is off or asleep at the scheduled time, the run starts when it is back. It waits until the next one is due, and at most a day. After that the app says the run was missed. A run started with "Run now" waits 10 minutes.
- Sleep pauses a run. Only sleep past its 60 minutes loses it. A run is also lost when the computer can't reach the server for about 30 seconds, a restart of the server included, when the member signs out or quits OpenWork, and when the feature is turned off. A lost run is never repeated, because it may already have sent or changed something.
- The computer does one thing at a time. A long run delays other automations there, and tasks sent from another computer.
- "No desktop connected" on the Automations page means that none of the member's computers is connected. It does not say whether the right one is. The automation's list of runs shows each one that waited in vain. A scheduled time that comes while a run is in progress is skipped and not listed, and after the server was down only the latest is.
- "Keep it off" and "Nothing" under Settings › Devices are about tasks from other devices, and do not stop automations. Pausing an automation stops its future runs and one that waits, but not one in progress: cancel that run. To stop all of them on a computer, start OpenWork there with `OPENWORK_AUTOMATION_RUNNER=off`, which also stops tasks from other devices.
- Members can use only the organization's models. An administrator can also use another model that their own computer offers.
- A computer restored from another one's backup counts as the same computer, so either one may take a run.

Administrators see these automations in the portal, with the times and outcomes of their runs. They can disable and delete them, but not change, turn on or start them. Disabling does not stop a run in progress. Deleting does, within about a minute. They can't read what a run said. The admin API does return an automation's instructions, as it does for one in the cloud.

What the server keeps: the automation itself, and its last 50 finished runs with their times, outcome, any error, up to 20,000 characters of the result, the ids of the chat and workspace, the computer that ran it, the name of a connection that has to be fixed, and token counts. The chat stays on the computer. The audit log records each creation, change, move, manual start and cancellation, and each run a computer picks up. It never holds instructions or results.

To turn the feature off, unset `DESKTOP_AUTOMATIONS`. A run in progress stops within about a minute and shows as interrupted. The automations stay in the list as needing attention, and members can still move them to the cloud. **Before you go back to a server version without this feature, delete these automations or have members move them to the cloud.** An older version would run them in the cluster.

## Usage reset requests

A member whose daily or weekly limit has run out can ask for more from the Usage page of the desktop app. Administrators see the request under Requests in the admin portal. Approving gives the member a full fresh allowance: their daily and weekly spend both return to zero, and their plan does not change. The desktop app words the request as a smaller increase; the approval is larger than it says. A member can have one request waiting, and can ask once per limit per period. A request nobody reviews expires when its limit resets. Every request, approval and decline is in the audit log.

## Health checks

`/healthz`, `/readyz` and `/startupz` answer on every host except workspace hosts. `/readyz` answers 503 until the database records the latest migration the server holds.

## Desktop users

People in the organization install the OpenWork desktop app and point it at `PUBLIC_URL`. On a Mac, `scripts/install-macos.sh` does both; its header lists the variables for an unattended run.

The installer also turns on OpenWork's own activation step, so the app stays locked until the member links it to the organization:

1. On first open, the page shows the organization's server already filled in. The member continues in the browser and signs in.
2. OpenWork asks "Link OpenWork Enterprise". The member confirms. After a cancel, the member quits OpenWork and opens it again before retrying.

Running the installer again keeps the link. If the app was already linked to another server, it may not ask again.

The server holds every desktop on OpenWork's newer chat engine (v2).

Members use only the organization's models. Admins may also add their own providers and local models. Desktops update in-app only to the version this server was tested with. A desktop on the alpha channel may go one patch past it while signed in, and has no cap while signed out.

Connectors are enabled in the admin portal. In the desktop, "Add connector" answers with a message that says where connectors are managed.

When a member asks their agent in the desktop chat to connect a service, the chat can show a card with a Connect or Reconnect button. The card appears when all of these are true:

- the agent calls `search_capabilities` with `intent` set to `connect`;
- the request names exactly one service, by its provider id, such as `github`;
- an admin has enabled that service;
- the member has a grant for it, and has not connected it or must reconnect.

When any of these is not true, the member gets a text answer. The agent decides whether to send the intent, so your vMCP configuration needs two things. The composite tool `search_capabilities` must take the parameters `query` and `intent` and pass both to `0-openwork-helper`. Its description must tell the agent when to set `intent`. vMCP's `0-openwork-helper` entry needs a token exchange, whether `MEMBER_SKILLS` is on or off. If `MEMBER_SKILLS` is on, it is already in place. If not, follow steps 1 to 3 of [Members' own skills](#members-own-skills) in that order.

After connecting a service, the member quits OpenWork and opens it again. Until then the agent may not see the service's tools.

Organization skills come from `WORKSPACE_SKILLS_REPO` at `WORKSPACE_SKILLS_COMMIT`. Workspaces fetch them at start, and the desktop agent reads the same pinned skills through the organization's cloud tools (`list_skills` and `get_skill`). For desktops and organization agents, three limits apply:

- The repository must be on a host that serves `<repo>/archive/<commit>.tar.gz`, such as GitHub or Gitea. GitLab is not supported.
- The server pod must reach that host on port 443, and also the download host the archive URL redirects to.
- Desktops get the skills only when workspaces and MCP tools are both on. The pin is part of the workspace settings, and the desktop reads skills only through the cloud tools. With MCP off, the desktop Library lists no organization skills.

### Members' own skills

With `MEMBER_SKILLS` on, a member can create a skill in the desktop app, under Library, Add, Skill. Only that member can see it. Their agent on the desktop, in the OpenCode CLI and in their browser workspace can use it. Automations in the cloud and personal agents cannot, because their results can reach other people. An automation on the member's own computer can, as it runs in their desktop app.

**Turn it on in this order:**

1. Run a server version that has this setting, with `MCP_EXCHANGE_CLIENT_SECRET` set and `MEMBER_SKILLS` off.
2. Restart vMCP. A vMCP session opened before the server upgrade cannot read a skill created after the session opened.
3. Give vMCP's `0-openwork-helper` entry a token exchange for the audience `urn:open-cowork:helper`. Never do this before step 1. An older server, or one without that secret, refuses the exchange, and every desktop then loses `search_capabilities`, `execute_capability`, `get_skill` and `list_skills`.
4. Set `MEMBER_SKILLS=true`.

To turn it off, set `MEMBER_SKILLS=false`. Leave the token exchange in place: the desktop's connect card uses it too. Members' skills stay in the database and come back when the setting is on again.

**Create, edit and delete.** A new skill can be used at once when the member names it or picks it. The agent finds it unprompted after the desktop's next check, about 5 minutes later. Four limits apply: 50 skills a member, 64 KiB a skill, 60 creates, edits and deletes an hour, and one skill at a time. A skill keeps its name: the desktop's editor does not send a rename. A member cannot use a name that an organization skill already has. When an organization skill with the same name is published later, it takes over, and the member's copy stays in their Library.

The browser workspace's Library does not list a member's own skills, and creating one there is refused with a message that points to the desktop app.

**Share a skill with everyone.** Sharing is with the whole organization only, and an administrator decides:

1. The member opens `/skills` on the public host, which `/home` links to, and asks. The request covers the text as it is at that moment. A later edit needs a new request.
2. An administrator opens **Requests** in the admin portal and reviews the exact text. The page warns about characters that do not show, because they can hide instructions. It names the first 10 kinds and counts the rest. An approved text reaches every member's agent.
3. The administrator downloads `SKILL.md` and commits it, unchanged, to the skills repository at the path the page shows. The portal knows only the commit the server runs, so look for a newer file at that path first. The server has no write access to that repository.
4. Move `WORKSPACE_SKILLS_COMMIT` to the new commit. The request reads "published" once the server has loaded a skill with that name and exactly that text. An editor or a Git setting that changes line endings or the last newline makes the text a different one.

A request can also read "the organization's skill has different text". That is normal when the approved text updates a skill the organization already has: commit it. It also appears when someone edits the skill in the repository after it was published. Committing the downloaded file then would undo that edit.

An administrator can read a member's skill only while a request for it is waiting or after it was approved. Without a skills repository, `/skills` offers no sharing. After each start the server reads the repository in the background; until that succeeds, `/skills` offers no asking and the portal tells you not to commit yet. If that lasts, check `WORKSPACE_SKILLS_COMMIT` and the server log for `org skills not loaded`.

The desktop app's own Share page does not share a skill. With a skills repository, it answers with a pointer to `/skills`. With personal agents off it has nobody to offer, so tell members about `/skills` yourself.

**Backup.** Members' skills exist only in the server's database, so its backup is the only copy.

**When a member leaves.** Their skills stay in the database, where nobody can read them, and they are there again if the member comes back. Their waiting and approved requests disappear from the admin portal, so download an approved `SKILL.md` before then.

**Deleting.** A deleted skill can be restored with Undo in the desktop app. The server keeps a member's 50 most recently deleted skills, and any whose text was approved for sharing. Older ones are removed for good.

**Audit actions:** `member_skill.create`, `member_skill.save`, `member_skill.archive`, `member_skill.restore`, `member_skill.ask`, `member_skill.withdraw`, `member_skill.approve` and `member_skill.decline`. They record ids, sizes and SHA-256 digests, never a skill's name or text.

### Organization agents

An organization agent is a set of instructions shared with every member's desktop, workspace and OpenCode CLI. Members pick it in the agent list, unless it is a `subagent`. Each agent is one file, `agents/<name>.md`, at the root of the skills repository. The server loads the agents with the skills, at the same commit, and the same three limits apply. With workspaces or MCP tools off, no surface gets organization agents.

```markdown
---
description: "Reviews a diff for bugs and missing tests."
mode: all
---
Review the diff. List the bugs first, then the missing tests.
```

- **Name:** lowercase letters, digits and single hyphens, at most 64 characters. Two names that differ only in their hyphens count as the same agent, and the server keeps the first by name.
- **Settings used:** `description` and `mode`. Other settings, such as `model`, `temperature` and `hidden`, are ignored. An agent that a member picks runs on the member's chosen model.
- **Mode:** members can pick a `primary` or `all` agent. Other organization agents can hand work to a `subagent` or `all` agent. The default is `all`. The desktop's Library lists a `subagent` too, although members can't pick it.
- **Restricted agents are skipped.** The server skips a file that sets `tools`, `permission`, `permissions`, `disable` or `disabled`. No surface receives those limits, so the agent would run without them.
- **Valid YAML only.** The server skips a file when it can't read the settings at the top. Put quotes around a description that contains a colon and a space, or that starts with a bracket. YAML reads an unquoted value in braces as a mapping, so `description: {draft}` loads with an empty description; quote a description that uses braces.
- **Reserved names are skipped.** The server skips an agent named `build`, `plan`, `general`, `explore`, `compaction`, `title` or `summary`, or any name that starts with `openwork`. Those names belong to OpenCode's and the desktop's own agents.
- **Expanded text is skipped.** OpenCode expands `{env:…}` and `{file:…}` in an agent's text on the member's machine or workspace, so `{file:~/.ssh/id_rsa}` would send that file to the model. The server skips an agent whose description or instructions contain `{env:` or `{file:`, an Open CoWork token (`ocw_` followed by a token), a key in the `sk-` style, or a NUL character. The key rule matches any word that starts `sk-` and goes on for 20 or more letters, digits, hyphens or underscores, so an ordinary hyphenated phrase that starts `sk-` trips it too. Avoid such strings. `${HOME}` and `${{ … }}` stay as written, so they are allowed.
- **Limits:** the first 32 agents by name, and 32 KiB for each file. The server also skips a file with no instructions or with an unknown `mode`. Every other `.md` file in `agents/` becomes an agent, so keep a `readme.md` elsewhere.

Every signed-in member gets every organization agent on the desktop, in their workspace and in the OpenCode CLI. Automations in the cloud and personal agents don't get them.

The id differs by surface. Workspaces and the CLI use the file name, such as `code-review`, so `opencode run --agent code-review` picks it. Desktops use a longer id, such as `openwork-cloud-agent-plg_orgagents-cob_codereview`.

When each surface sees a change to the repository or the pin:

- The server loads the catalogue once per process, so a new `WORKSPACE_SKILLS_COMMIT` needs a server restart.
- The CLI reads it within about 10 minutes, or at once after `opencode service restart`.
- A workspace reads it at its next start or token cycle, up to about 72 hours.
- A desktop reads it about every 5 minutes, and when the app lists its agents.

Until the first load after a server start succeeds, the catalogue is empty, and a failed load retries after 5 minutes. A workspace that starts or cycles in that window has no organization agents until its next cycle.

The org config on the admin portal's Org config page can change organization agents on workspaces and the CLI, but not on desktops:

- A published `agent.<name>` replaces the organization agent of that name whole. Fields are not merged with the file.
- A published `"agent": {"<name>": {"disable": true}}` switches that agent off.

A member's own OpenCode config is read after the organization's, so in the CLI a member can rewrite or disable an organization agent. An organization agent is a default, not a control.

Workspaces and the CLI also get a size limit. The server adds agents in name order while their config stays within 128 KiB, and skips any agent that would go over; a later, smaller agent can still fit. An organization agent switched off by a published `disable` still counts toward the 128 KiB. The description of each `all` or `subagent` agent reaches the model on every turn, so a large catalogue costs context. Desktops are not limited this way.

When the skills repository loads, the server logs `org agents loaded: <count> agents at <commit>`. If it skipped any files, a second line, `warn: org agents skipped:`, names the first 20 and the reason for each. The first time a workspace or CLI config is built from a loaded repository, agents over the size limit are named in `warn: org agents over 128 KiB for workspaces and the CLI: <names>`.

On a Mac where the CLI is signed in to the organization, the desktop may list each organization agent twice, once as its own and once from the CLI's config.

After you upgrade to the first release with organization agents, publish once on the **MCP Grants** page. Until then the desktop can't read the agents. The same page shows whether members can read them. That check runs every five minutes, so the page can ask for the publish for a few minutes after you publish. If you go back to an older server version later, publish again from that version.

### Desktop text settings

The org config, edited on the admin portal's Org config page, can carry an `ocw_desktop` object. The server reads it for the desktop app and strips it from the config that OpenCode loads. All three fields are optional:

| Field | Limit | Use |
|---|---|---|
| `prompt` | A string of 1 to 20,000 characters, not all blank. | The organization's prompt, sent to every member's desktop. Workspaces do not get it. |
| `onboardingPrompts` | 2 or 3 strings, each 1 to 500 characters. | The desktop's onboarding prompts, sent to desktops and workspaces. |
| `onboardingPromptDescriptions` | 2 or 3 strings of at most 120 characters, one for each onboarding prompt. Needs `onboardingPrompts`. | A short description of each onboarding prompt, in the same order. |

With MCP tools on, members who can use the Google provider also get a fixed instruction, after the organization's prompt, that points the agent to the organization's tools for Google content and to the built-in transfer tools for whole files.

Any other key inside `ocw_desktop` is refused when the config is saved, and the org config's rules on strings apply to these fields too. For example:

```json
{
  "ocw_desktop": {
    "prompt": "You work for Example Org. Answer in plain English.",
    "onboardingPrompts": ["Summarize my week", "Draft a status update"],
    "onboardingPromptDescriptions": ["From your calendar", "For your team"]
  }
}
```

## Tool approvals

An admin can make chosen organization tools ask the member before they run. The form "Ask before these tools" on the admin portal's Org config page does this without hand-edited JSON. It adds a rule to the config in the editor, and the rule counts only once that config is published. A workspace picks it up at its next start or token cycle, and the desktop app the next time it starts. The CLI picks it up within about 10 minutes, or at once after `opencode service restart`. For example, this asks before one GitHub tool and before every tool of the `docs` backend:

```json
{
  "permission": {
    "tools_github_create_issue": "ask",
    "tools_docs_*": "ask"
  }
}
```

Who sees the prompt:

| Where | Prompt |
|---|---|
| OpenCode CLI | Yes, by default, on OpenCode 2.x, which the server needs. A member can turn it off in their own config or with `--auto`. |
| Browser workspaces | Yes. A member's own config cannot turn it off. |
| Desktop app | Yes, for entries whose key starts with `tools_`. The app applies them the next time it starts, and restores them if a member edits its OpenCode config file. Other permission keys (`bash`, `edit`, `websearch`, `*`) do not reach desktops. |
| Automations in the cloud, and personal agents | Never. They do not receive the org config. |
| [Automations on a member's computer](#automations-on-a-members-computer) | As in the desktop app. The prompt waits at that computer. |

In the CLI and in workspaces, a member can also answer "Always allow", which stops later prompts for that tool. GitHub tools that write are the exception in workspaces: they ask every time (see [Coding in a workspace](#coding-in-a-workspace)). The desktop app offers "Allow for session" instead, which stops later prompts for that tool in that session.

- In a cloud task, an agent in another chat can reject an organization tool's prompt but cannot approve it. The member answers it.
- An approval is a prompt, not a limit. The grants on the **MCP Grants** page stay the hard allow and deny. An approval never gives a member a tool that the grants block.
- A call that an [app page](#mcp-tools-toolhive-vmcp) makes never shows this prompt. The call is refused when an ask or deny rule covers the tool.
- A [live artifact](#live-artifacts) never shows this prompt either. It can't call a tool that an ask or deny rule covers.
- A `deny` on a `tools_` key reaches the CLI, workspaces and the desktop app as an OpenCode policy, not a rule. The member still sees the tool, and a call to it fails with "Blocked by configuration policy". An ask or an "Always allow" answer does not lift it. In the CLI and in the desktop app, a member's own config might add an allow policy that lifts it; this is not yet tested. The **MCP Grants** page stays the hard deny.
- These conversions apply to the top-level `permission` only. A `tools_` entry inside an agent's own `permission` stays an OpenCode rule: a deny there hides the tool instead of refusing it, and desktops do not receive it.
- Deny an organization tool with a plain `"deny"`, or with a `*` pattern such as `"tools_docs_*": {"*": "deny"}`. OpenCode checks these tools against `*` only. Any other pattern under a `tools_` key matches nothing, and it is not rejected, so the tool stays allowed.
- The form does not add an ask where a `deny` in the config already covers the tool, because the deny already refuses the call.
- OpenCode's built-in Explore agent normally has no access to these tools. A tool set to ask becomes available to it, with the same prompt.
- `opencode run` cannot show a prompt. It rejects a call to a tool set to ask, and the run carries on without it. With `--auto` it approves the call.
- Web search in workspaces has its own permission, `websearch`. An ask on a search backend's tools does not cover it. To ask before web searches there too, add `"websearch": "ask"` to `permission` in the editor.
