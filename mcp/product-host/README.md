# Product host MCP — Żar i Szlif

Host-deployed MCP server for the Żar i Szlif `sprawnosci` catalog and the signed-in user's
own personal tasks. A separate team activity/task POC is opt-in and test-only. It runs as a
plain Node 24 + TypeScript container (Streamable HTTP, stateless) and authenticates callers
with **the same Supabase Auth session the application already uses** — the JWT Supabase
issues to the browser/mobile client. No new identity provider, no separate MCP token
exchange, no service-role credentials.

```
MCP client ──Authorization: Bearer <Supabase access token>──▶ mcp/product-host
                                                                 │ verifies HS256 (shared secret)
                                                                 │ or ES256 (trusted Supabase JWKS)
                                                                 ▼
                                                Supabase PostgREST /rest/v1/sprawnosci
                                                Supabase PostgREST /rest/v1/personal_tasks
                                                test-only team activity/task tables + RPCs
                                                     as the calling user (RLS applies)
```

By default, two read-only catalog tools and two owner-scoped personal-task tools use fixed
column projections and the same task domain service behind MCP and `/api/tasks`. The gated
team-task POC uses separate tables and does not change personal-task behavior. There is no
SQL executor, arbitrary URL fetch or admin surface.

## Current tasks vs. team-task POC

The four tools below are the established Product Host contract. `list_tasks`
and `manage_task` operate only on caller-owned `public.personal_tasks`: ownership is derived
from the verified Supabase session (`auth.uid()`/RLS), and PostgREST receives the caller's
bearer token. Team membership, invitations, and the bootstrap call described below are
server-backed, but do not create a team-task relation in this established contract. The
`sprawnosci` tools read a catalog; they do not associate a team task with a catalog item.

The original four tools are joined by `team_overview`, `manage_team_invitation`, and
`google_integration_status`. `manage_team_invitation` supports invite, accept, revoke and
resend. These calls pass the verified caller's Supabase token to RLS-scoped reads and
authenticated database functions; the database derives the acting user/team and enforces
leader or invitee authority. Invitation results omit email addresses, and the tool does not
send email. There is no client-supplied team/member selector.

When optional Google integration credentials are configured, the host also registers
`create_calendar_event` and `create_google_task`. Each call uses the authenticated Product
user id, that user's stored connection, and the Google grant they previously authorized in
the Product Web consent flow. The tools accept no Google tokens and do not initiate OAuth
consent. They are absent when the integration is not configured; `google_integration_status`
then returns `configured:false`.

`list_tasks` and `manage_task` still operate only on caller-owned `public.personal_tasks`.
Team invitations do not create the separate ZARI-794 POC tasks. The `sprawnosci` tools read
a catalog; they do not associate tasks with a catalog item.

Do not conflate these distinct features:

- Product Web task/activity drafts in `localStorage` are browser-local, not server rows.
- `personal_tasks` are server-backed personal tasks, not team-assigned tasks.
- Product team membership and invitations are server-backed, but do not create a task/
  activity relation.
- Optional Google Calendar/Tasks writes are external-provider actions, not Product team-task
  assignment. They require an existing user-authorized connection.

ZARI-794 implements a **separate source-level TEST POC** in this branch. It does not change
`personal_tasks` or the established production contract above.

| POC tool | Source behavior |
| --- | --- |
| `create_team_activity` / `get_team_activity` | A leader creates an activity with a stable UUID; an active member can read activities for their team. |
| `create_team_task` | A leader assigns an activity-linked task to an active member of the same team. Creation requires an idempotency key. |
| `list_team_tasks` / `get_team_task` | A leader sees their team's tasks; a member sees only tasks assigned to them. |
| `manage_team_task` | The assignee updates status or completes a task; the leader or assignee can archive it. Mutations require an expected version. |

Exact input fields (all team IDs and acting-user IDs are derived server-side, never supplied):

| Tool | Input |
| --- | --- |
| `create_team_activity` | `title` (string, 1–200); optional `description` (string or null, max 4000) |
| `get_team_activity` | `activity_id` (UUID) |
| `create_team_task` | `activity_id`, `assignee_id` (UUIDs), `title` (1–200), optional `description` (string or null, max 4000), optional `due_at` (ISO 8601 with offset or null), required `idempotency_key` (8–128 chars) |
| `list_team_tasks` | optional `status` (`open`/`in_progress`/`done`/`archived`), `limit` (1–100, default 25), `offset` (integer ≥ 0, default 0) |
| `get_team_task` | `task_id` (UUID) |
| `manage_team_task` | `action` (`update`/`complete`/`archive`), `task_id` (UUID), `expected_version` (integer ≥ 1); `status` (`open`/`in_progress`/`done`) is required for `update` and forbidden for other actions |

The POC tools are **disabled by default**. Registration requires
`MCP_TEAM_TASKS_POC_ENABLED=true` and `MCP_ENVIRONMENT=test`; the config loader rejects an
enabled POC with any other environment label. This is an exposure guard, not proof that a
server points at the authorized TEST service.

The model is in `20261225_team_activities_tasks.sql`; rollback and SQL fixture are in
`20261225_team_activities_tasks_rollback.sql` and `20261225_team_activities_tasks_test.sql`.
The migration creates a separate UUID-backed activity table because the existing host has no
server-backed activity identifier. All row reads use the caller's bearer token and RLS; writes
go through authenticated-only, caller-derived RPCs. No service-role path is added.

**Verification boundary:** the migration, schema/RLS readback, authenticated leader/assignee
MCP flows, denials and fixture cleanup passed on dedicated TEST for source SHA
`7627ba3b09ec131d68a5ab4b0fc53dd9e8be10ca`. Live TEST E2E has not been repeated on the
integrated follow-up head. After integrating ZARI-774, local typecheck, build and tests pass;
fresh independent CTO review is pending. Nothing here authorizes production DDL or deployment.

### Source and migration evidence (2026-12-24)

The source baseline is Product `main` at
`43d00890f50aaee962d9c1ba027e90c1e077fe81`. Repository source and migration tests describe
contracts; they are not by themselves proof of which SQL is installed in a live database.
The following later issue receipts supersede older “prepared, not applied” wording:

- **Personal tasks:** `20261220_personal_tasks.sql` (rollback
  `20261220_personal_tasks_rollback.sql`) was applied to the owner-identified Product
  Supabase service `r2gnunvpkqwmuew1tupbf7lx` from protected PR #237 merge
  `e8cf161fcaab1d4e6ff55c8d8d6becb34db11e6e` (forward blob
  `e03e4cc980a0cdb0b74d0b576f28c7aae08e7c85`). The ZARI-647 operator receipt records
  successful apply/readback, RLS/grants/audit checks and a restored pre-migration backup
  (`01a29523-9e81-7420-a1cb-17009044100f`). Its later QA receipt records applicable
  production personal-task checks as PASS using operator-observed evidence, while noting
  that QA did not itself make an authenticated MCP call
  (`01a29e26-8f1f-771f-ab84-f7ecfc0e8cd1`). This is evidence for the scoped personal-task
  contract, not for team assignment or a live authenticated team-task POC.
- **Team membership/invitations:** the team schema source is
  `20261221_product_teams.sql` (PR #253, merge
  `b0478335b0b788a836ffcb802d0422007af9ddc7`). ZARI-671 records the schema as present and
  the ZARI-677/ZARI-682 database changes as applied. The function-grant correction is
  `20261221_product_teams_function_grants.sql` (PR #254, merge
  `3c793a55823b6250be4e8920e7473ee662c589b0`); the recipient-only invitation policy is
  `20261221_product_teams_invitation_recipient.sql` (PR #257, merge
  `0a7a1f4f8916f53dcc3ce047fa572718e457f876`), with live policy readback recorded in
  ZARI-682. The later invitation revoke/resend migration
  `20261224_product_teams_invitation_lifecycle.sql` was applied from PR #280 merge
  `795900ece5bbfea05dd1f97ef0254a3295550081` (blob
  `eabe045f836ca4536ed6d550d4ffe9e74c86c969); ZARI-773 records function/ACL readback.
  That receipt explicitly says full restoreability is **NOT_VERIFIED** and authenticated
  invitation E2E was **NOT_RUN**. These receipts do not claim every migration file in this
  directory was applied.

## Tools

All tools run every PostgREST request with the caller's own bearer token, so row level
security behaves exactly as it does for the application.

### `list_sprawnosci`

| arg      | type                                            | notes                                   |
| -------- | ----------------------------------------------- | --------------------------------------- |
| `query`  | string                                          | case-insensitive match on `tytul`/`opis` |
| `poziom` | `odkrywcy` \| `zwiadowcy` \| `wedrownicy`        | exact match                             |
| `aspekt` | `fizyczny` \| `intelektualny` \| `duchowy` \| `spoleczny` | exact match                    |
| `grupa`  | string                                          | exact match                             |
| `limit`  | integer 1–100, default 25                       | page size                               |
| `offset` | integer ≥ 0, default 0                          | rows to skip                            |

Returns `{ environment, items, count, limit, offset }`. `environment` is the deployment label
from `MCP_ENVIRONMENT` (`unknown` when unset) and never affects the query. `items` is one page;
`count` is the **exact total
number of rows matching the filters** (from PostgREST `Content-Range`, requested with
`Prefer: count=exact`), so `offset + items.length < count` means another page exists. An
`offset` past the last row is a valid empty page — PostgREST answers HTTP `416` with
`Content-Range: */<total>`, which this service maps to `items: []` and `count: <total>`; a
`416` without a usable total, or any other missing/unparseable total, is a tool error — the
service never reports the page length as `count`. Each item is exactly:

`id, poziom, aspekt, grupa, grupa_label, tytul, wymagania, opis, tagi, zaktualizowano`

### `get_sprawnosc`

Arg `id` (non-empty string). Returns `{ environment, ...item }` — the same fields as one
`items` entry plus the deployment label — or a tool error (`isError: true`) when no
row matches — absence is reported to the model, not as a protocol failure.

### `list_tasks`

| arg      | type                                          | notes                                    |
| -------- | --------------------------------------------- | ---------------------------------------- |
| `status` | `open` \| `in_progress` \| `done` \| `archived` | optional; archived rows are excluded by default |
| `limit`  | integer 1–100, default 25                     | page size                                |
| `offset` | integer ≥ 0, default 0                        | rows to skip                             |

Returns `{ environment, items, count, limit, offset }` from `public.personal_tasks`, scoped
by RLS to the caller. Each item is exactly
`id, title, description, status, due_at, version, created_at, updated_at, archived_at` —
never `owner_id` or `idempotency_key`.

### `manage_task`

| arg               | type                                                        | notes                          |
| ----------------- | ----------------------------------------------------------- | ------------------------------ |
| `action`          | `create` \| `update` \| `archive` \| `reopen`                | required                       |
| `task_id`         | UUID                                                        | required except for `create`   |
| `expected_version`| integer ≥ 1                                                 | required except for `create`; from a previous read |
| `idempotency_key` | 8–128 chars of letters, digits, `.` `_` `:` `-`              | `create` only; a retry returns the first row |
| `title`           | string 1–200                                                | `update`                       |
| `description`     | string ≤ 4000 or null                                       | `update`; null clears          |
| `due_at`          | ISO 8601 date-time or null                                   | `update`; null clears          |
| `status`          | `open` \| `in_progress` \| `done`                             | `update`; archived only via `archive` |

Returns `{ environment, task }`. The owner is always the verified session subject
(`auth.uid()`); no tool argument can set or change it. `update`/`archive`/`reopen` fail with
a version-conflict tool error when `expected_version` is stale, so a concurrent change is
never overwritten. `create` with an `idempotency_key` is retry-safe. The tool is declared as
a write (`readOnlyHint: false`), potentially destructive (`destructiveHint: true`) and not
generally idempotent (`idempotentHint: false`).

### `team_overview`

No arguments. Returns `{ environment, teams, members, invitations }` from fixed projections
of the Product team tables. Every query carries the caller's bearer token; database RLS
limits team and invitation visibility. Results omit email addresses and are capped at 100
rows per collection.

### `manage_team_invitation`

| arg             | type                                         | notes                                   |
| --------------- | -------------------------------------------- | --------------------------------------- |
| `action`        | `invite` \| `accept` \| `revoke` \| `resend` | required                                |
| `email`         | valid email, max 320 chars                   | `invite` only; existing Product account |
| `invitation_id` | UUID                                         | `accept`, `revoke` and `resend`         |

The authenticated database function derives the acting user/team from `auth.uid()` and
enforces leader/invitee permission, invitation state and expiry. The tool does not send
email, accept a team/user selector, or expose an invitation recipient email. Invitation
retries/acceptance use database idempotency; revoked, accepted, expired and foreign
invitations fail closed.

### `google_integration_status`

No arguments. Returns the signed-in user's `{ configured, connected, status, googleEmail,
timeZone, calendarReady, taskListReady }`. When optional Google credentials are absent,
returns `configured:false`, `status:"unavailable"`; the Google write tools are not registered.

### `create_calendar_event` and `create_google_task`

These tools are registered only when the optional Google integration is configured:

- `create_calendar_event`: `title` (1–200 chars), `start`, `end`, `idempotency_key`
  (8–128 chars); optional `description`, `location`, `time_zone`.
- `create_google_task`: `title` (1–200 chars), `idempotency_key` (8–128 chars); optional
  `notes` and `due`.

Both use the verified Product session subject and its encrypted, previously user-authorized
Google connection. They do not accept Google tokens or initiate consent. Provider actions
remain owner-scoped and idempotent by key.

## HTTP contract

| route                                       | method      | behaviour                                                        |
| ------------------------------------------- | ----------- | ---------------------------------------------------------------- |
| `/health`                                   | GET         | `200 {ok:true,name,version,environment}` — public                  |
| `/__release.json`                           | GET         | `200 {commit,source}` runtime provenance, or `503` fail-closed when `SOURCE_COMMIT` is missing/invalid — public |
| `/`                                         | GET         | short service info — public                                      |
| `/.well-known/oauth-protected-resource`     | GET         | RFC 9728 metadata (see below)                                    |
| `/.well-known/oauth-protected-resource/mcp` | GET         | the same document at the resource's path-aware URI (RFC 9728 §3.1) |
| `/mcp`                                      | POST        | Streamable HTTP MCP, stateless, requires a Supabase bearer token |
| `/mcp`                                      | GET/DELETE  | `405` with `Allow: POST` (no SSE stream, no sessions)            |
| `/api/tasks`                                | GET         | `200 {items,count,limit,offset}` for the caller's tasks; query `status`, `limit`, `offset` |
| `/api/tasks`                                | POST        | `201 {task}` from `{title,description?,dueAt?,idempotencyKey?}`   |
| `/api/tasks/<uuid>`                         | PATCH       | `200 {task}` from `{action?,expectedVersion,title?,description?,dueAt?,status?}` |
| `/api/tasks` and `/api/tasks/<uuid>`         | OPTIONS     | `204` CORS preflight for the allowlisted Product Web origin, no bearer token required |
| anything else                               | any         | `404`                                                            |

`/api/tasks` is the same owner-scoped domain service the MCP task tools use; it is the
product API for the application, not a second data path. Invalid input is `400`
`invalid_request`, an absent or foreign task is `404 not_found`, and a stale
`expectedVersion` is `409 {error:"version_conflict", current_version}`. Error bodies never
carry database text or task content.

### Team enrollment on first Product access

Every authenticated Product entry path (`POST /mcp` and `/api/tasks[/<uuid>]`) calls
`rpc/product_team_bootstrap()` with the caller's own token before serving the request, so a
verified user has exactly one team even when the Web team panel never mounts. The call is
idempotent and takes no argument: identity is the signed token's `auth.uid()`, while the
current email and its confirmation state come from the authoritative `auth.users` row, never
from the token's `email` claim. An existing membership is reused (never moved or
re-provisioned), and concurrent first requests converge through the database's per-user lock
and one-active-membership index. An identity the database cannot enroll (absent, unconfirmed
or invalid email, normalized-address collision) is refused with `403
{error:"team_enrollment_required"}` before any tool or task query runs; a rejected token is
`401` with the challenge below and a database outage is `502 upstream_error`. The host never
enumerates `auth.users` and never accepts a team id, member id or role from the request.

### CORS (Product Web only)

Browser access to `/api/tasks` is limited to one exact origin, `PRODUCT_WEB_ORIGIN`
(default `https://panel.zariszlif.pl`). An allowed origin is echoed back in
`Access-Control-Allow-Origin` (never `*`) with `Vary: Origin` on every task-API response,
including `401`, `403`, `404`, `409` and `5xx`, so the Product Web client can read the
error status. The preflight is answered before authentication with
`Access-Control-Allow-Methods: GET, POST, PATCH` and
`Access-Control-Allow-Headers: authorization, content-type, cache-control, pragma`; it
never requires or echoes a bearer token. `Access-Control-Allow-Credentials` is never set:
the API uses an `Authorization` header, not cookies. A request whose `Origin` is not the
allowlisted origin is refused with `403 {error:"origin_not_allowed"}` before
authentication and before any database access; requests without an `Origin` header
(server-to-server, MCP clients, curl) are unaffected. CORS applies to `/api/tasks`,
`/api/tasks/<uuid>` and `/api/integrations/google/**`; `/mcp` and the public routes are
unchanged.

### Optional Google Calendar/Tasks integration (ZARI-772)

An authenticated user can explicitly connect their own Google account to create events in
a dedicated **Żar i Szlif** Google Calendar and tasks in a dedicated **Żar i Szlif** Google
Tasks list. This is separate from Product Web sign-in: the Web sign-in calls Supabase
GoTrue's Google provider without explicit `scopes` or `queryParams`, so the repository does
not establish its effective Google scopes; those depend on external Supabase Auth provider
configuration. After sign-in, the user's explicit connect action starts this service's
direct Google authorization-code + PKCE flow. The existing Supabase session authenticates
the integration endpoints, while the Google grant is only for the Calendar/Tasks API and
does not replace the Product session. No integration route writes to Google until the user
completes this connection.

The authorization request sends `include_granted_scopes=false`; this is a separate,
explicit authorization flow, not Google's incremental authorization. Product MCP
protected-resource scopes, advertised separately as `email` and `profile`, govern access
to the MCP and are not Google API scopes.

Least scopes: `openid`, `email`,
`https://www.googleapis.com/auth/calendar.app.created`,
`https://www.googleapis.com/auth/tasks`. No full `calendar`, `calendar.events` or Drive
scope is requested. Google defines `calendar.app.created` for creating secondary calendars
and managing events on those calendars; the service creates a secondary calendar and writes
events to its returned ID. Ownership or admin access to another calendar does not replace
the needed OAuth grant. The Tasks scope is broader at the Google API level, but this
service writes only to its dedicated list. Operating on primary or arbitrary existing
calendars would be a changed requirement needing a separately reviewed broader scope.
On connect/reconnect the service reuses the stored calendar/list ids or one existing
matching title, so normal reconnects create no duplicate calendar or list. The browser
never receives Google access/refresh tokens or the OAuth client secret.

| route | method | behaviour |
| --- | --- | --- |
| `/api/integrations/google/status` | GET | `{configured,connected,status,googleEmail,timeZone,calendarReady,taskListReady}`; never tokens. Returns `configured:false,status:"unavailable"` when the integration env is unset |
| `/api/integrations/google/connect` | POST | `{timeZone?}` → `{authorizationUrl,expiresInSeconds}` with PKCE S256, opaque encrypted state, `access_type=offline`, `prompt=consent` |
| `/api/integrations/google/complete` | POST | `{code,state}` completes consent for the authenticated owner, stores encrypted tokens, provisions/reuses the dedicated calendar and task list |
| `/api/integrations/google/disconnect` | POST | revokes the Google grant and deletes the local encrypted connection/ledger; a Google 5xx/429 leaves the row for retry |
| `/api/integrations/google/calendar/events` | POST | `{title,description?,location?,start,end,timeZone?,idempotencyKey}` → `201 {event,replayed}` |
| `/api/integrations/google/tasks` | POST | `{title,notes?,due?,idempotencyKey}` → `201 {task,replayed}` |

The integration OAuth redirect URI is
`https://panel.zariszlif.pl/integrations/google/callback/` (served by Product Web's static
callback page). `GOOGLE_INTEGRATION_CLIENT_ID`, `GOOGLE_INTEGRATION_CLIENT_SECRET`,
`GOOGLE_INTEGRATION_TOKEN_KEY` (32 random bytes, base64url/base64/hex) and the optional
`GOOGLE_INTEGRATION_REDIRECT_URI` configure it; none set keeps the feature unavailable,
partial/invalid values refuse startup. Tokens are encrypted at rest with AES-256-GCM using
an owner-bound AAD before PostgREST sees them; PostgREST calls carry the caller's Supabase
token and RLS restricts rows to `auth.uid()`.

Google does not require a second OAuth client for this flow. An existing Web client can be
used if this exact callback is registered, Product Host has authorized secure access to its
client ID and secret, and the project's API and consent settings permit the request. A
separate client is optional isolation. Repository source does not verify which client
Supabase Auth currently uses or whether either callback is registered externally.
The legacy Cloudflare worker's `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` and `drive.file`
scope belong to a separate flow and are not read or reused here. See Google's [web-server
OAuth documentation](https://developers.google.com/identity/protocols/oauth2/web-server),
[Calendar scopes](https://developers.google.com/workspace/calendar/api/auth), and
[Tasks scopes](https://developers.google.com/workspace/tasks/auth).

Idempotency is enforced through `google_integration_writes` for both kinds plus a
deterministic Google Calendar event id/hash. Calendar writes are safe to retry after an
ambiguous response because the same event id collides instead of duplicating. Google Tasks
has no client-supplied id: `shortcut:` mapping guarantees replay idempotence after a known
response, while an ambiguous provider 5xx followed by retry can still duplicate that task.
429/5xx responses retry bounded (3 attempts, `Retry-After` capped at 5s); invalid/expired
access tokens refresh once; `invalid_grant` marks the connection `needs_reconnect`.
**Live Google OAuth consent and real Calendar/Tasks writes are NOT_VERIFIED in this
repository** until the owner provisions or authorizes the integration client configuration
and registers the redirect URI; all tests use isolated Google/PostgREST fixtures.

Missing, malformed, expired, forged, `alg:none`, unsupported-algorithm, wrong-`aud` or
unapproved OAuth-`client_id` token on `POST /mcp` ⇒ `401` with

```
WWW-Authenticate: Bearer resource_metadata="<MCP_PUBLIC_ORIGIN>/.well-known/oauth-protected-resource"
```

Metadata document:

```json
{
  "resource": "<MCP_PUBLIC_ORIGIN>/mcp",
  "authorization_servers": ["<SUPABASE_PUBLIC_URL>/auth/v1"],
  "bearer_methods_supported": ["header"],
  "scopes_supported": ["email", "profile"]
}
```

`authorization_servers` is the **client-visible** Supabase origin (`SUPABASE_PUBLIC_URL`,
or `API_EXTERNAL_URL`), not the internal URL used server-side for PostgREST: a self-hosted
stack's `http://api-gw-…:8000` alias is not resolvable by any MCP client.

Both the origin-wide and the path-aware (`/.well-known/oauth-protected-resource/mcp`)
well-known URIs serve this document; the path-aware one is what RFC 9728-compliant MCP
clients probe first.

This host is only the OAuth **resource server**: it advertises Supabase Auth as the
authorization server and validates the resulting access token. It does not implement
authorization, consent or PKCE. An AI client can complete authorization only when the
shared Supabase Auth service has its OAuth 2.1 server enabled
(`GOTRUE_OAUTH_SERVER_ENABLED`) and exposes the matching discovery/authorization/token
routes. That is shared-Auth configuration owned outside this repository and requires
explicit owner authorization. When `SUPABASE_JWT_ISSUER` is pinned it must match the exact
`iss` claim Supabase issues (normally `<SUPABASE_PUBLIC_URL>/auth/v1`, including scheme);
an origin-only or `http://` value rejects every genuine token. The only exception is the
explicitly time-bounded cutover overlap described below, which never covers OAuth tokens.

### OAuth token binding

Supabase OAuth access tokens carry a `client_id` claim; first-party browser sessions
(password, OTP, Google, anonymous) do not. This service treats the presence of
`client_id` as "OAuth token" and accepts it only when

- `client_id` is exactly one of `MCP_OAUTH_CLIENT_IDS` (empty by default: no OAuth client
  is trusted), and
- `aud` contains `MCP_RESOURCE_AUDIENCE` exactly (default `<MCP_PUBLIC_ORIGIN>/mcp`, the
  resource published in the metadata).

A token minted for another OAuth client, or audienced for another resource, is `401` even
when it is otherwise a genuine Supabase token. A bare RFC 8707 `resource` claim or a
caller-supplied header/parameter is never accepted as proof; only the signed claims count.
Tokens without `client_id` keep the previous behaviour on both `/mcp` and `/api/tasks`, so
existing web sessions are unaffected.

`authenticated` must remain the first `aud` entry: GoTrue compares the request audience
with `aud[0]`, and PostgREST validates `aud` only when `jwt-aud` is configured. Appending
the MCP resource preserves both.

Supabase's token endpoint does not add a resource-specific audience by itself
(`supabase/auth#2610`: RFC 8707 `resource` is ignored). Binding therefore needs the native
custom access token hook, prepared here as a versioned proposal, **not applied**:

- `migrations/proposals/20261220_oauth_mcp_resource_audience_hook.sql` — function
  `public.product_mcp_access_token_hook` reads the database settings
  `product.mcp_oauth_client_ids` and `product.mcp_resource_audience`, appends the resource
  only for approved clients and leaves every other session untouched;
- `..._rollback.sql` and `..._test.sql` (DO-block assertions; run in a disposable Postgres,
  never the live database).

Activation is shared-Auth configuration owned by the operator and needs explicit owner
approval (coordinate with the OAuth consent/activation work): install the function, set
both database settings, configure GoTrue's `[auth.hook.custom_access_token]` URI and
restart Auth. The hook runs on every token issuance, so it must stay a no-op for
non-approved clients; the proposal's test asserts that, plus audience order, refresh
idempotency and untouched first-party sessions. A genuine OAuth exchange with PKCE against
the installed Auth version and live positive/negative MCP calls with real OAuth clients are
**not** covered by these tests and remain required before OAuth is production-ready.

The owner-approved Auth plan (2026-12-21) uses `SITE_URL=https://panel.zariszlif.pl`,
`GOTRUE_JWT_ISSUER=https://supabase-staging.51.89.174.58.sslip.io/auth/v1` (no trailing
slash), `GOTRUE_OAUTH_SERVER_ENABLED=true`,
`GOTRUE_OAUTH_SERVER_AUTHORIZATION_PATH=/oauth/consent/` and dynamic registration off.
The issuer must be identical in Auth, the protected-resource metadata
`authorization_servers` entry and `SUPABASE_JWT_ISSUER`; changing it changes `iss` on
every newly issued access token, so pinned consumers move in the same window (refresh
tokens and current sessions stay valid). The gateway exposes only
`/auth/v1/.well-known/{oauth-authorization-server,openid-configuration,jwks.json}` and
`/auth/v1/oauth/{authorize,clients/register,token,userinfo}` without an API key;
`/auth/v1/oauth/authorizations/**` stays behind the publishable key plus the user session,
and nothing else is opened.

### Google-backed user authorization

Google sign-in is a Supabase GoTrue provider sign-in, not a second identity system: the
user who signs in with Google at Product Web gets an ordinary first-party Supabase session.
Those tokens carry provider metadata (`app_metadata.provider = "google"`) but no
`client_id`, so this service treats them exactly like password or OTP sessions on both
`/mcp` and `/api/tasks`, under either HS256 or ES256 (`test/auth.test.ts` pins the shape).
Provider metadata is never client identity.

For an MCP client the browser flow does not involve this origin: the client follows the
`401` challenge to the protected-resource metadata, discovers Supabase Auth as the
authorization server, and opens its authorization endpoint. Sign-in (including Google) and
consent happen on Product Web's consent page, which returns the authorization code to the
client's own redirect URI. There is therefore no login entry, Google callback or token
route at the MCP origin, and this service never sees or places a token in a URL. After
consent the client exchanges the code (PKCE) with Supabase Auth and sends the resulting
token to `/mcp`; it carries `client_id` and is accepted only for an approved client bound
to the exact resource audience above. Its `sub` is the same Supabase user as the Product
Web session, so RLS and team enrollment see one identity.

Verified in this repository with isolated fixtures: discovery metadata and challenge
consistency, first-party Google session acceptance (HS256/ES256), approved-client OAuth
acceptance with same-user continuity, and denial of foreign clients and wrong resources.
**Live Google consent and a genuine PKCE exchange are NOT_VERIFIED**: they need the
Google-enabled consent page and the shared Supabase Auth/MCP OAuth configuration, which
are owned by separate tasks. As of 2026-12-23 the Supabase authorization-server discovery
endpoints answer `401` without an API key, so no live exchange was attempted.

### Issuer cutover overlap

Pinning the new issuer would otherwise reject every already-issued first-party token
signed with the old one until the client refreshes. During the cutover window only, set
both `SUPABASE_JWT_LEGACY_ISSUER` (the exact previous issuer) and
`SUPABASE_JWT_LEGACY_ISSUER_UNTIL` (an absolute RFC 3339 deadline). The verifier then
accepts the legacy issuer only for tokens **without** `client_id`, only before the
deadline, and never as a substitute for the signature, `exp`/`nbf`, audience, subject or
OAuth client/resource checks. Both issuers must name the same Supabase instance host, and
an incomplete or contradictory pair refuses to start.

Plan (access-token lifetime is Supabase Auth's `JWT_EXP`, default **3600 s**; confirm the
deployed value before setting the deadline):

1. Before cutover: deploy this change with the legacy pair unset. Behaviour is unchanged.
2. At cutover: change the Auth issuer, `SUPABASE_JWT_ISSUER` and the metadata together,
   and set `SUPABASE_JWT_LEGACY_ISSUER=<old>` plus
   `SUPABASE_JWT_LEGACY_ISSUER_UNTIL=<cutover + JWT_EXP + clock tolerance>` (e.g. +3700 s
   for the default). Sessions refresh against the new issuer and keep working; tokens
   that do not refresh simply expire.
3. After the deadline: old-issuer tokens are rejected by the deadline check even if the
   variables are left set. Remove both variables (and redeploy) once no old-issuer token
   can be live; `git revert` of this change is also safe at that point.

Overlap rollback: restore the previous Auth issuer and `SUPABASE_JWT_ISSUER`; the legacy
pair can stay until its deadline because it only widens the exact old issuer for
first-party tokens. No signing key is rotated, so passwords, refresh tokens and sessions
are untouched.

Rollback: restore the previous Auth env and restart, remove the gateway routes, revert the
issuer pin, then run `..._rollback.sql`. Disabling the OAuth server stops new OAuth
exchanges but does not invalidate already issued access/refresh tokens (they are ordinary
Supabase sessions), so revoke the grants first when that is required; no signing key is
rotated, so passwords and existing sign-ins are untouched.

### Asymmetric Supabase signing (ES256) during the Auth overlap

Supabase's OAuth activation plan adds an EC P-256 signing key while keeping the legacy
HS256 secret, so Auth may issue either kind of access token during the overlap. This
service accepts both:

- **HS256** keeps verifying against `SUPABASE_JWT_SECRET` exactly as before, with no
  network dependency.
- **ES256** is verified with `jose` against the configured trusted JWKS
  (`SUPABASE_JWKS_URL`, default `<SUPABASE_PUBLIC_URL>/auth/v1/.well-known/jwks.json`).
  The key set is cached for at most 10 minutes, refreshed on an unknown `kid` with a 30s
  cooldown between fetches, and a fetch is aborted after 5s. A key URL supplied by the
  token (`jku`, `jwk`) is never followed.

Both paths run the same claim checks (issuer pin, `aud` including `authenticated`,
`exp`/`nbf`, subject, OAuth client/resource binding), so a switch of signing algorithm
cannot weaken authorization. `alg` is restricted to HS256/ES256; `none`, RS256 and
relabelled tokens are rejected. If the JWKS is unreachable, ES256 tokens are rejected
(fail closed) while HS256 sessions keep working.

`GET /__release.json` is the runtime provenance readback, with the same canonical schema
as Product Web:

```json
{"commit":"<40-hex SOURCE_COMMIT>","source":"jtrtdhrst/zar-i-szlif"}
```

Only the repository identity and the exact commit are published. `SOURCE_COMMIT` is
trimmed, must be exactly 40 hex characters and is reported lowercase; anything else
(branch name, tag, short SHA, empty value) is never published. When it is missing or
invalid the route answers `503 {"error":"release_provenance_unavailable"}` with
`Cache-Control: no-store`, and `/health` keeps working — the image-backed deployment has
no `SOURCE_COMMIT`, so provenance being unavailable must not take liveness down.

## Configuration

| variable              | required | default                     | meaning                                                     |
| --------------------- | -------- | --------------------------- | ----------------------------------------------------------- |
| `PORT`                | no       | `8080`                      | HTTP port                                                   |
| `MCP_PUBLIC_ORIGIN`   | yes (prod) | `http://127.0.0.1:$PORT`  | public origin used in the metadata document and the 401 challenge |
| `PRODUCT_WEB_ORIGIN`  | no       | `https://panel.zariszlif.pl` | exact browser origin allowed to call `/api/tasks` (CORS); one origin, no wildcard or path |
| `SUPABASE_URL`        | yes      | —                           | Supabase URL used **server-side** for PostgREST (may be an internal alias in self-hosted stacks) |
| `SUPABASE_PUBLIC_URL` | yes (prod) | falls back to `SUPABASE_URL` outside production | client-visible Supabase origin advertised as the auth server |
| `API_EXTERNAL_URL`    | no       | —                           | accepted alternative name for `SUPABASE_PUBLIC_URL` (standard in self-hosted Supabase) |
| `SUPABASE_ANON_KEY`   | yes      | —                           | anon/publishable key (never the service-role key)           |
| `SUPABASE_JWT_SECRET` | yes      | —                           | HS256 secret Supabase signs access tokens with              |
| `SUPABASE_JWT_ISSUER` | no       | unset                       | when set, `iss` is pinned to this value                     |
| `SUPABASE_JWT_LEGACY_ISSUER` | no | unset                     | previous issuer of the same instance, accepted for first-party tokens only during the cutover overlap |
| `SUPABASE_JWT_LEGACY_ISSUER_UNTIL` | no | unset               | absolute RFC 3339 deadline for that overlap; required together with the legacy issuer |
| `SUPABASE_JWKS_URL`  | no       | `<SUPABASE_PUBLIC_URL>/auth/v1/.well-known/jwks.json` | trusted JWKS used to verify ES256 access tokens; never taken from the token |
| `MCP_RESOURCE_AUDIENCE` | no     | `<MCP_PUBLIC_ORIGIN>/mcp`    | exact `aud` entry an OAuth token must carry; also the metadata `resource` |
| `MCP_OAUTH_CLIENT_IDS` | no      | unset (none trusted)        | comma/whitespace separated OAuth client ids allowed to call this MCP |
| `LOG_LEVEL`           | no       | `info`                      | `debug` \| `info` \| `warn` \| `error`                      |
| `MCP_ENVIRONMENT`     | no       | `unknown`                   | deployment label echoed in `GET /health` and every tool response (max 64 chars, trimmed, blank ⇒ `unknown`); team-task POC opt-in additionally requires exact value `test` |
| `MCP_TEAM_TASKS_POC_ENABLED` | no | `false`                  | `true` exposes the isolated team-task POC tools only when `MCP_ENVIRONMENT=test`; does not prove the configured Supabase target |
| `SOURCE_COMMIT`       | no       | unset                       | exact 40-hex Git commit supplied by Coolify for Git-backed deployments; published by `GET /__release.json`. Missing/invalid ⇒ that route is `503`, never a guessed revision |
| `GOOGLE_INTEGRATION_CLIENT_ID` | no | unset                 | Google OAuth web client id used by the Calendar/Tasks integration; a separate client is optional; none of the four Google vars set ⇒ feature unavailable |
| `GOOGLE_INTEGRATION_CLIENT_SECRET` | no | unset               | matching OAuth client secret; never logged or exposed |
| `GOOGLE_INTEGRATION_TOKEN_KEY` | no | unset                    | 32-byte AES-256-GCM key (base64url/base64/hex) for owner-bound token and OAuth-state encryption |
| `GOOGLE_INTEGRATION_REDIRECT_URI` | no | `<PRODUCT_WEB_ORIGIN>/integrations/google/callback/` | exact callback on Product Web allowed by Google Console |

The process refuses to start without `SUPABASE_URL`, `SUPABASE_ANON_KEY` and
`SUPABASE_JWT_SECRET`, and — when `NODE_ENV=production` — without a client-visible
`SUPABASE_PUBLIC_URL` (or `API_EXTERNAL_URL`). Advertising an internal Docker alias as the
auth server is a client-visible lie, so that case fails startup instead of serving bad
metadata. ES256 verification uses the trusted JWKS at `SUPABASE_JWKS_URL` (default
derived from the public Supabase origin); an unreachable JWKS rejects only ES256 tokens
and never falls back to unverified claims. Logs are redacted: bearer tokens and JWT-shaped strings never reach the log
stream, and the token is never included in an error message.

## Local run

```bash
cd mcp/product-host
npm ci
cp .env.example .env      # fill in placeholders, then export or use your own env loader
set -a && . ./.env && set +a
npm run build && npm start
curl -s localhost:8080/health
```

Checks:

```bash
npm run typecheck   # tsc over src + test
npm run build       # tsc src -> dist
npm test            # node:test, no live Supabase, generates its own HS256/ES256 fixtures
```

Tests mock `fetch`, so they need no network, no database and no real secrets. One optional
live-PostgREST test is skipped unless you opt in — it is the regression that a staging E2E
caught (quoted equality filters matching nothing):

```bash
PRODUCT_HOST_LIVE_TEST=1 \
LIVE_SUPABASE_URL=https://<project>.supabase.co \
LIVE_SUPABASE_ANON_KEY=<anon key> \
LIVE_ACCESS_TOKEN=<access token of a signed-in test user> \
npm test
```

## Database migration (controller-applied)

`migrations/20261112_sprawnosci_catalog_fields.sql` adds three **additive** columns to
`public.sprawnosci` (`opis`, `tagi`, `zaktualizowano`), backfills existing rows, adds two
indexes and a `before update` trigger that keeps `zaktualizowano` current.

Agents do not apply SQL. The operator applies it to the target Supabase database **before**
the MCP service is switched over.

Apply:

```bash
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 \
  -f mcp/product-host/migrations/20261112_sprawnosci_catalog_fields.sql
```

Verify:

```sql
select column_name, data_type, is_nullable, column_default
from information_schema.columns
where table_schema = 'public' and table_name = 'sprawnosci'
  and column_name in ('opis','tagi','zaktualizowano');

select count(*) as missing_opis from public.sprawnosci where opis is null;
select count(*) as empty_tagi from public.sprawnosci where cardinality(tagi) = 0;

select indexname from pg_indexes
where schemaname = 'public' and tablename = 'sprawnosci'
  and indexname in ('sprawnosci_tagi_gin','sprawnosci_zaktualizowano_idx');

select tgname from pg_trigger
where tgrelid = 'public.sprawnosci'::regclass and tgname = 'sprawnosci_touch';
```

Rollback (drops only what the forward migration created):

```bash
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 \
  -f mcp/product-host/migrations/20261112_sprawnosci_catalog_fields_rollback.sql
```

### Personal tasks (`20261220_personal_tasks.sql`)

This additive migration creates `public.personal_tasks` (owner, title, description,
status, due date, optimistic `version`, idempotency key, archive timestamp) and the
append-only audit table `public.personal_task_events`. RLS is enabled and forced on the
task table with select/insert/update policies for `owner_id = auth.uid()` and **no delete
policy**; the trigger stamps `archived_at`, bumps `version`, rejects owner/key changes and
writes the audit row. `anon` gets nothing; `authenticated` gets only the granted
statements.

**Applied to Product Supabase production.** The ZARI-647 operator receipt records the exact
reviewed migration applied to service `r2gnunvpkqwmuew1tupbf7lx`, with collision preflight,
RLS/grant/audit readback and a successfully restored pre-migration backup. See “Source and
migration evidence” above for the PR, SHA/blob, and receipt. This historical authorization
does not authorize any new migration or production write. The rollback below drops the task
and audit tables and can delete task data; do not run it without a separate owner-approved
data-preservation and rollback plan.

```bash
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 \
  -f mcp/product-host/migrations/20261220_personal_tasks.sql
```

Verify:

```sql
select relname, relrowsecurity, relforcerowsecurity from pg_class
where oid in ('public.personal_tasks'::regclass, 'public.personal_task_events'::regclass);
select polname, polcmd from pg_policy
where polrelid = 'public.personal_tasks'::regclass order by polname;
select tgname from pg_trigger
where tgrelid = 'public.personal_tasks'::regclass and not tgisinternal order by tgname;
```

Rollback (drops the triggers, functions, audit table and task table this migration
created; it deletes personal task rows, so confirm the target first):

```bash
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 \
  -f mcp/product-host/migrations/20261220_personal_tasks_rollback.sql
```

### Catalog backup access (`20261220_sprawnosci_backup_acl.sql`)

ZARI-650 removes direct API access to the catalog snapshot
`public.sprawnosci_backup_20261112`: the migration enables RLS with no policy and
revokes every table privilege from `anon` and `authenticated`. `service_role`
(BYPASSRLS) and the table owner keep administrative access; no other table, role or
global default privilege is touched. **It is prepared, not applied** — the operator
applies it only after owner authorization, and external runtime consumers must be
checked first. Apply the rollback as `postgres` so it replays the captured ACL
(`arwdDxtm` for both roles, no grant option) and the prior RLS state exactly:

```bash
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 \
  -f mcp/product-host/migrations/20261220_sprawnosci_backup_acl.sql
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 \
  -f mcp/product-host/migrations/20261220_sprawnosci_backup_acl_rollback.sql
```

`test/migrations.test.ts` pins both SQL files statement by statement. Its live ACL
positive/negative test runs only when `MIGRATION_ACL_TEST_URL` points at a disposable
database and `psql` is installed.

### Teams and membership (`20261221_product_teams.sql`)

Additive migration for the Product team model: `public.product_teams`,
`public.product_team_memberships`, `public.product_user_profiles`,
`public.product_team_invitations` and the append-only `public.product_team_events`.

Invariants are database-enforced:

- a user has **at most one ACTIVE membership** (`product_team_memberships_one_active_per_user`
  partial unique index), so concurrent joins cannot put one user in two teams;
- a team has **at most one ACTIVE `drużynowy`** (partial unique index) and, while it has any
  ACTIVE member, **exactly one** (deferred constraint trigger
  `product_team_memberships_guard`). The `drużynowy` is a membership row of that same team,
  so the leader always belongs to the team they lead;
- leadership transfer demotes and promotes in one transaction, so no other session ever
  sees a leaderless team.

`authenticated` gets `select` on the team tables only (RLS-scoped to the caller's team;
invitations for the team's `drużynowy` or addressed to the caller); every write is a `SECURITY DEFINER` function.
`public.product_user_profiles` has RLS, no policy and no grant: it mirrors the normalized
email keyed by `auth.users.id` for invite lookup and is never readable through the API.
`anon` gets nothing, and `auth.users` is never modified.

**API contract for the Web consumer (ZARI-671):**

| call | returns | notes |
| --- | --- | --- |
| `rpc/product_team_bootstrap()` | `team_id uuid` | idempotent; provisions the caller's isolated personal team on first call |
| `rpc/product_team_invite(p_email text)` | `invitation_id uuid` | `drużynowy` only; retry returns the pending invitation |
| `rpc/product_team_accept_invitation(p_invitation_id uuid)` | `team_id uuid` | invitee only; leaves a previous team; a leader with other members must transfer first; retry is idempotent |
| `rpc/product_team_revoke_invitation(p_invitation_id uuid)` | `revoked_at timestamptz` | `drużynowy` of the invitation's own team only; idempotent retry returns the same timestamp; accepted invitations are not revocable |
| `rpc/product_team_resend_invitation(p_invitation_id uuid)` | `expires_at timestamptz` | same leader/team check; extends the same invitation to `now() + 14 days` without sending email; revoked or accepted invitations are rejected |
| `rpc/product_team_transfer_leadership(p_new_leader uuid)` | `void` | current `drużynowy` only; target must be an ACTIVE member |
| `select` on `product_teams`, `product_team_memberships` | caller's team and members | no PII: opaque `user_id`s, role, dates |
| `select` on `product_team_invitations` | team's invitations and the caller's own | `drużynowy` for the whole team, otherwise only rows with `invitee_id = auth.uid()`; never an email |

There is no bulk backfill of `auth.users`: the shared Auth database also holds accounts
from other products, so membership is provisioned lazily per signed-in user instead of
importing unrelated accounts. `product_team_bootstrap()` is the entry point of every team
operation and refreshes the email mirror from the caller's authoritative `auth.users.email`
(lowercased and trimmed) only after `email_confirmed_at` is set, so a confirmed email change
is reflected on the next bootstrap even before the token refreshes and never regresses to a
stale JWT claim. Invitation lookup reads the same current confirmed `auth.users.email`
directly (see “Invitation lookup by current email”), so after a confirmed email change the
previous address stops resolving and the new one resolves even before that next bootstrap. An absent, unconfirmed or malformed address is rejected (a token whose subject has no
`auth.users` row is treated as unauthenticated), and a second account claiming the same
normalized address is rejected by the unique constraint (GoTrue's SSO duplicate-email
exception is the documented boundary). Teams are never deleted: when the last ACTIVE member
leaves, the team is marked `retired_at`, its pending invitations are revoked, and it can
never accept a member again. The Product MCP host calls `product_team_bootstrap()` on every
authenticated entry path (see “Team enrollment on first Product access”), which is what gives
a user a team without opening the Web panel; Web-side activation remains ZARI-671.

Residual privacy note: the normalized address is stored (not encrypted) in the no-grant
mirror table until the separate encryption/blind-index track lands; it is never returned by
the API or MCP tools.

**The team model is present in Product Supabase production.** ZARI-671 records the team
schema as present and its ZARI-677/ZARI-682 production changes as applied; ZARI-682 records
live readback of the recipient-only invitation policy. The later invitation revoke/resend
migration is separately evidenced by ZARI-773. See “Source and migration evidence” above.
This is evidence from those specific issue receipts, not a fresh database inspection by
this documentation change and not proof that every migration file in this directory was
applied. Do not re-apply an already installed migration or infer team-task support from
these team tables. The rollback below removes team data and requires a separate,
owner-approved preservation and rollback plan.

```bash
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 \
  -f mcp/product-host/migrations/20261221_product_teams.sql
```

Verify:

```sql
select relname, relrowsecurity from pg_class
where oid in ('public.product_teams'::regclass, 'public.product_team_memberships'::regclass,
              'public.product_user_profiles'::regclass, 'public.product_team_invitations'::regclass,
              'public.product_team_events'::regclass);
select indexname from pg_indexes where schemaname = 'public' and tablename like 'product_team%';
select proname, prosecdef, proconfig from pg_proc
where pronamespace = 'public'::regnamespace and proname like 'product\_%';
select count(*) from public.product_team_memberships where left_at is null; -- invariants hold on real rows
```

Rollback (drops only what the forward migration created; dump the five tables first if
team data must survive):

```bash
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 \
  -f mcp/product-host/migrations/20261221_product_teams_rollback.sql
```

`test/team-membership-migration.test.ts` pins both SQL files and runs the full fixture
scenario (`migrations/20261221_product_teams_test.sql`: enrollment, multiple members,
exactly one leader, normalized email collision, cross-team denial, unauthorized
membership/leadership changes, invite/accept retries, expired invitation, leaderless-team
guard) plus concurrent bootstrap/transfer and rollback preservation only when
`MIGRATION_TEAMS_TEST_URL` points at a disposable database with `psql` installed.

### Team function grants (`20261221_product_teams_function_grants.sql`)

Corrective migration for ZARI-677. Supabase's schema default privileges grant EXECUTE on
new `public` functions explicitly to `anon`, `authenticated` and `service_role`, so the
`revoke ... from public` in the teams migration left `anon` able to execute all seven team
functions and `authenticated` able to execute the trigger helper directly. This migration
revokes EXECUTE from `public`, `anon` and `authenticated` on exactly those seven functions
and re-grants `authenticated` only the six intended entry points. `service_role`, the
function owner and operator roles keep their access; shared default privileges, tables,
policies, rows and unrelated functions are untouched. It must run after the teams
migration:

```bash
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 \
  -f mcp/product-host/migrations/20261221_product_teams_function_grants.sql
```

Verify the effective privileges:

```sql
select p.proname,
       has_function_privilege('anon', p.oid, 'EXECUTE') as anon,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated,
       has_function_privilege('service_role', p.oid, 'EXECUTE') as service_role
from pg_proc p
where p.pronamespace = 'public'::regnamespace and p.proname like 'product\_%'
order by 1;
```

The rollback (`20261221_product_teams_function_grants_rollback.sql`) deliberately restores
nothing: it preserves every row and the narrowed ACLs, and the documented restore of the
broader grants requires explicit owner/security approval. `test/team-function-grants-migration.test.ts`
pins all three SQL files and reproduces the Supabase default-privilege fixture, the effective
ACL readback, intended/denied calls, idempotency, the original team invariants and rollback
preservation when `MIGRATION_TEAMS_GRANTS_TEST_URL` points at a disposable database with
`psql` installed.

### Invitation recipients (`20261221_product_teams_invitation_recipient.sql`)

Additive migration for ZARI-682: an invited person could not discover an invitation
addressed to them, so the Web had to ask for its UUID out of band. It adds one SELECT
policy next to the unchanged leader policy, letting `authenticated` read only invitations
whose `invitee_id` is `auth.uid()`. The row filter is identity, not state, so a recipient
also sees their own expired, revoked or accepted invitation and the client can show why it
is no longer actionable; acceptance stays `product_team_accept_invitation(uuid)`, which
still re-checks the invitee, expiry and state. Every other policy, the select-only table
grants and all rows are unchanged. It must run after the teams migration:

```bash
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 \
  -f mcp/product-host/migrations/20261221_product_teams_invitation_recipient.sql
```

Verify:

```sql
select polname, polcmd, pg_get_expr(polqual, polrelid)
from pg_policy
where polrelid = 'public.product_team_invitations'::regclass
order by polname;
```

Rollback drops only the invitee policy and preserves every row and the leader policy:

```bash
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 \
  -f mcp/product-host/migrations/20261221_product_teams_invitation_recipient_rollback.sql
```

`test/team-invitation-recipient-migration.test.ts` pins all four SQL files and, when
`MIGRATION_TEAMS_INVITATION_TEST_URL` points at a disposable database with `psql`
installed, runs the fixture
(`migrations/20261221_product_teams_invitation_recipient_test.sql`: two inviting teams and
five identities, recipient visibility across teams, unrelated-user denial, leader
visibility, expired and accepted invitations, write/anon denial, existing invariants) plus
idempotency and rollback preservation.

### Confirmed enrollment email (`20261221_product_teams_confirmed_email.sql`)

Corrective migration for ZARI-685: `product_team_bootstrap()` mirrored the email from the
signed JWT `email` claim and only checked it was non-empty, so an unconfirmed address could
enroll and a stale token could overwrite a newer mirror. This additive migration replaces
only that function: the caller stays `auth.uid()`, while the current address and its
confirmation state come from the authoritative `auth.users` row (`email`,
`email_confirmed_at`). A token whose subject has no `auth.users` row is unauthenticated
(`42501`); an absent, unconfirmed or malformed address is rejected (`22023`) before any
write; a normalized-address collision still raises `23505`. The mirror lifecycle,
memberships, idempotency, per-user lock, every other function, policy, grant and row are
unchanged. It must run after the teams migration (the already-applied migrations stay in
place):

```bash
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 \
  -f mcp/product-host/migrations/20261221_product_teams_confirmed_email.sql
```

Verify the definition and the effective grants:

```sql
select pg_get_functiondef('public.product_team_bootstrap()'::regprocedure);
select has_function_privilege('anon', 'public.product_team_bootstrap()', 'EXECUTE') as anon,
       has_function_privilege('authenticated', 'public.product_team_bootstrap()', 'EXECUTE') as authenticated;
```

The rollback (`20261221_product_teams_confirmed_email_rollback.sql`) restores the previous
function definition, changes no data and keeps the narrowed EXECUTE grants; it re-opens the
unverified JWT-email behavior and is only for reverting the source change.
`test/team-confirmed-email-migration.test.ts` pins all five files and, when
`MIGRATION_TEAMS_CONFIRMED_EMAIL_TEST_URL` points at a disposable database with `psql`
installed, runs the fixture
(`migrations/20261221_product_teams_confirmed_email_test.sql`: confirmed enrollment,
unconfirmed/missing/malformed rejection with no writes, deleted-identity rejection, a
confirmed email change with a stale token, duplicate normalized address, existing member,
anon denial), concurrent bootstrap and rollback preservation.

### Invitation lookup by current email (`20261221_product_teams_invite_current_email.sql`)

Corrective migration for ZARI-690: `product_team_invite(p_email)` resolved the invitee only
through `product_user_profiles.email_normalized`, so after a confirmed Auth email change and
before the invitee's next bootstrap the old address still resolved and the new one did not.
This additive migration replaces only that function: the caller stays `auth.uid()`, the
`drużynowy` check, the per-caller advisory lock and the invitation idempotency are unchanged,
and the invitee is resolved from the current `auth.users.email` (lowercased and trimmed) of an
existing Product profile, only when `email_confirmed_at` is set. A normalized address matching
more than one Product profile is rejected (`21000`) instead of picking one; an absent,
unconfirmed or unknown address keeps the existing `22023` rejection. The invitation still
stores the invitee UUID, never the address, and the function returns only the invitation id.
No row, table, policy, other function, shared Auth setting or grant is widened. It must run
after the teams and confirmed-email migrations (the already-applied migrations stay in place):

```bash
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 \
  -f mcp/product-host/migrations/20261221_product_teams_invite_current_email.sql
```

Verify the definition and the effective grants:

```sql
select pg_get_functiondef('public.product_team_invite(text)'::regprocedure);
select has_function_privilege('anon', 'public.product_team_invite(text)', 'EXECUTE') as anon,
       has_function_privilege('authenticated', 'public.product_team_invite(text)', 'EXECUTE') as authenticated;
```

The rollback (`20261221_product_teams_invite_current_email_rollback.sql`) restores the previous
mirror-based definition, changes no data and keeps the narrowed EXECUTE grants; it re-opens
the stale-address lookup and is only for reverting the source change.
`test/team-invite-current-email-migration.test.ts` pins all six files and, when
`MIGRATION_TEAMS_INVITE_EMAIL_TEST_URL` points at a disposable database with `psql` installed,
runs the fixture
(`migrations/20261221_product_teams_invite_current_email_test.sql`: old/new addresses before
and after the invitee's next bootstrap, stale token, retry idempotency, stable invitee UUID,
unconfirmed/deleted/never-enrolled identities, ambiguous normalized match, existing
invitation, self-invite, member and anon denial, mirror privacy), the authenticated-only ACL
and rollback preservation.

### Google Calendar/Tasks integration (`20261224_google_integrations.sql`)

Additive migration for ZARI-772. Creates `public.google_integrations` (one encrypted
connection per `owner_id`, unique Google subject, calendar/list ids, status and timezone)
and `public.google_integration_writes` (idempotency ledger keyed by owner + kind + key,
cascading on disconnect/account deletion). Both tables force RLS with owner-only
`auth.uid()` policies; `anon` has no grants and `authenticated` can no longer read or
write another user's rows. No plaintext token, client secret or provider credential is
stored or granted. Apply with the controller after review (never from an agent run):

```bash
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 \
  -f mcp/product-host/migrations/20261224_google_integrations.sql
```

Rollback (`20261224_google_integrations_rollback.sql`) drops only the two tables, their
triggers and trigger functions; disconnect users first if Google grants must also be
revoked. `test/google-integrations.test.ts` pins the RLS, grants, immutability and
additive rollback contract.
### Invitation revoke, resend and expiry lifecycle (`20261224_product_teams_invitation_lifecycle.sql`)

Additive migration for ZARI-773. It adds the two missing invitation actions without
changing any existing table, policy, row or function: `product_team_revoke_invitation`
returns the row's `revoked_at` (same timestamp on an idempotent retry; an accepted
invitation raises `22023`), and `product_team_resend_invitation` extends the same
invitation row to `now() + 14 days` and returns the new expiry (it revives an expired
pending invitation; accepted, revoked or retired-team invitations raise `22023`). Both
accept only the active `drużynowy` of the invitation's own team, serialize on the caller
advisory lock and lock the invitation row, so a concurrent revoke/accept cannot both
apply; a foreign or unknown invitation returns `P0002` without revealing another team's
rows. Both are `SECURITY DEFINER` with empty `search_path`, `authenticated` gets EXECUTE,
and `public`/`anon` get nothing. It must run after the base teams migration and the
email-resolution consistency migration:

```bash
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 \
  -f mcp/product-host/migrations/20261224_product_teams_invitation_lifecycle.sql
```

Verify:

```sql
select has_function_privilege('anon', 'public.product_team_revoke_invitation(uuid)', 'EXECUTE') as anon_revoke,
       has_function_privilege('authenticated', 'public.product_team_revoke_invitation(uuid)', 'EXECUTE') as authenticated_revoke,
       has_function_privilege('anon', 'public.product_team_resend_invitation(uuid)', 'EXECUTE') as anon_resend,
       has_function_privilege('authenticated', 'public.product_team_resend_invitation(uuid)', 'EXECUTE') as authenticated_resend;
```

Rollback drops only the two functions and preserves every row:

```bash
psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 \
  -f mcp/product-host/migrations/20261224_product_teams_invitation_lifecycle_rollback.sql
```

`test/team-invitation-lifecycle-migration.test.ts` pins all three SQL files and, when
`MIGRATION_TEAMS_INVITATION_LIFECYCLE_TEST_URL` points at a disposable database with
`psql` installed, runs the fixture
(`migrations/20261224_product_teams_invitation_lifecycle_test.sql`: leader-only
authorization, cross-team and anon denial, revoke idempotency and terminal state,
re-invite after revoke, accepted-invitation immutability, expiry rejection before
resend, resend extension without identity change, retired-team rejection), the
authenticated-only ACL, a concurrent revoke/accept race and rollback preservation.

## Deployment contract

- Source: `jtrtdhrst/zar-i-szlif`, branch `main` after reviewed merge.
- Coolify production delivery is the Git-backed application `xevk2uwgf7lgbnflyvwkaoqp`
  (cutover 2026-12-17; its public `/__release.json` is the deployed-revision readback).
  The image-backed resource `z4ikllc2j5zvhjr2tyloovmg` and its image are retained as the
  rollback consumer. Its image is a local registry tag, not the GHCR tag, so
  `.github/workflows/product-host-oci.yml` no longer publishes automatically on main:
  it keeps PR verification and is available only as an explicit trusted-main
  `workflow_dispatch` for manual rollback reproduction, until COO closes that rollback
  window. The repository-side watch contract is
  `ops/coolify/product-mcp-host-watch-paths.json`; see
  `docs/ops/product-service-delivery.md`.
- Coolify application built **from GitHub**, base/build context `mcp/product-host`,
  Dockerfile `mcp/product-host/Dockerfile`, exposed port `8080`.
- Public domain `https://mcp.zariszlif.pl` ⇒ `MCP_PUBLIC_ORIGIN=https://mcp.zariszlif.pl`.
- Container healthcheck: the Dockerfile probes `/health`.
- Runtime provenance: Coolify supplies `SOURCE_COMMIT` for Git-backed deployments and
  `GET /__release.json` publishes it after exact 40-hex validation. That readback ties a
  running container to a merged `main` SHA; it is the evidence a native push deploy is
  verified with, not a substitute for the Coolify deployment record.
- Runtime secrets (`SUPABASE_URL`, `SUPABASE_PUBLIC_URL` — or `API_EXTERNAL_URL` —
  `SUPABASE_ANON_KEY`, `SUPABASE_JWT_SECRET`, optionally `SUPABASE_JWT_ISSUER` and
  `SUPABASE_JWKS_URL`) are injected by Coolify. Optional OAuth binding settings
  `MCP_RESOURCE_AUDIENCE` and `MCP_OAUTH_CLIENT_IDS` are environment configuration, not
  secrets. None of them are
  baked into the image. Staging example:
  `SUPABASE_URL=http://api-gw-…:8000` (internal) plus
  `SUPABASE_PUBLIC_URL=https://supabase-staging.51.89.174.58.sslip.io` (what clients must
  use). With `NODE_ENV=production` the container exits at startup if no client-visible
  origin is configured.
- Database migration is applied by the controller first (see above), then the app is
  deployed, then the smoke below is run.

### Smoke after deploy

```bash
BASE=https://mcp.zariszlif.pl

curl -s "$BASE/health"
curl -s "$BASE/__release.json"
curl -s "$BASE/.well-known/oauth-protected-resource"

# unauthenticated POST must be 401 with a resource_metadata challenge
curl -s -o /dev/null -D - -X POST "$BASE/mcp" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}'
```

Authenticated canary (uses a real application login; never commit the token):

```bash
TOKEN="$(curl -s -X POST "$SUPABASE_URL/auth/v1/token?grant_type=password" \
  -H "apikey: $SUPABASE_ANON_KEY" -H 'content-type: application/json' \
  -d '{"email":"...","password":"..."}' | jq -r .access_token)"

curl -s -X POST "$BASE/mcp" \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_sprawnosci","arguments":{"limit":3}}}'

# product task API (same session; own rows only)
curl -s "$BASE/api/tasks?limit=3" -H "authorization: Bearer $TOKEN"
```

Rollback: redeploy the previous immutable image digest in Coolify. Rolling the database
back is only needed if the code is rolled back past this feature; the forward migration is
additive, so an older image keeps working with the new columns in place.

## Security notes

- Only `SUPABASE_ANON_KEY` + the caller's token reach PostgREST. The service-role key is
  never read by this service, so a compromised deployment cannot bypass RLS.
- Free-text `query` values are stripped of characters that terminate a PostgREST filter
  expression (`,`, `(`, `)`, `"`, `*`, `%`, `\`) before being interpolated into
  `or=(tytul.ilike.*…*,opis.ilike.*…*)`.
- Equality filters (`poziom`, `aspekt`, `grupa`, `id`) are emitted **unquoted**
  (`eq.<url-encoded value>`). PostgREST compares the literal string for `eq."value"` on a
  text column, so quoting silently returns zero rows; a value containing `,`, `(`, `)` or
  `"` is rejected as an invalid argument instead of being emitted, so a filter can never
  silently change meaning.
- No PII is projected beyond the catalog columns; the caller's `sub` is used only for
  logging correlation and never injected into a query.
- Personal task ownership is derived only from the verified Supabase session
  (`auth.uid()` in the database). No tool argument or API field can set `owner_id`, and the
  RLS policies plus the update trigger reject owner or idempotency-key changes. The task
  DTO allowlist deliberately omits `owner_id` and `idempotency_key`.
- Task writes use optimistic concurrency (`version`) and an optional per-owner
  idempotency key; a stale version is a conflict, not an overwrite, and a retried create
  returns the row created by the first attempt. Task text is never logged and never placed
  in an error body.
- The live personal-task target is unverified in this delivery: the migration and code are
  tested against a disposable Postgres, not the production Supabase project. Release stays
  pending until the actual target, schema and rollback are verified by their owners.

Preview gate E2E 2026-11-12.
