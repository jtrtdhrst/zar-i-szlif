# Optional Google Calendar and Tasks integration (ZARI-772)

Scope: `jtrtdhrst/zar-i-szlif`, Product Web + Product host (`mcp/product-host`).
This integration is opt-in per user and creates only entries in an app-created
secondary calendar and task list named **Żar i Szlif**. It does not request full
Google Calendar or Drive access and does not change sign-in.

## Product sign-in and Google API authorization are separate

- Product Web's Google sign-in calls Supabase GoTrue's Google provider with a
  redirect target and no explicit `scopes` or `queryParams` override. The
  repository therefore does not establish the effective Google sign-in scopes;
  those depend on external Supabase Auth provider configuration and are
  **NOT_VERIFIED** from source.
- After the user has a Product Supabase session, an explicit Connect action
  starts a separate direct Google authorization-code + PKCE flow through Product
  Host. The Supabase session authenticates the integration endpoints; the
  resulting Google grant is used for Calendar/Tasks APIs and does not create or
  replace the Product session. No integration route writes to Google until the
  user completes this connection.
- The integration callback is:
  `https://panel.zariszlif.pl/integrations/google/callback/`
- The integration requests `include_granted_scopes=false`. It is a separate,
  explicit authorization flow, not Google's incremental authorization.
- Product MCP protected-resource scopes (advertised separately as `email` and
  `profile`) concern access to the Product MCP. They are not Google Calendar or
  Tasks API scopes.

## Requested Google API scopes

- `openid`, `email` identify the Google account linked by this integration.
- `https://www.googleapis.com/auth/calendar.app.created` lets the integration
  create secondary calendars and manage events on those calendars. The current
  code creates a secondary Żar i Szlif calendar and writes events to its
  returned ID. User ownership or calendar administration does not replace the
  OAuth grant. A future requirement to use primary or arbitrary existing
  calendars would need a separately reviewed broader scope; it is not needed
  for current behavior.
- `https://www.googleapis.com/auth/tasks` is required for task writes. Google
  defines this scope broadly, while this integration uses the dedicated Żar i
  Szlif task list.

No full `calendar`, `calendar.events`, or Drive scope is currently requested.

## Owner-provisioned external configuration

1. Use a Google OAuth web client for the direct integration flow. A second,
   dedicated client is optional isolation, not a Google requirement. An existing
   Web client can be reused only if the exact callback below is registered, the
   Product Host has authorized secure access to its client ID and secret, and
   the project's API and consent settings allow the request. The repository
   does not establish the current Supabase sign-in client ID or its registered
   callback URIs.
2. Register this exact authorized redirect URI:
   `https://panel.zariszlif.pl/integrations/google/callback/`
3. Enable Google Calendar API and Google Tasks API for that Google Cloud project.
4. Bind these Product Host environment variables (values are secrets, never
   committed or logged):
   - `GOOGLE_INTEGRATION_CLIENT_ID`
   - `GOOGLE_INTEGRATION_CLIENT_SECRET`
   - `GOOGLE_INTEGRATION_TOKEN_KEY` — 32 random bytes as base64url, base64 or 64
     hex characters (generate locally and keep out of output)
   - optionally `GOOGLE_INTEGRATION_REDIRECT_URI` if the exact URI differs

   For scoped GitHub Actions consumption, the repository Actions secrets are named
   `CLIENT_ID` and `CLIENT_SECRET`; the manual main-only workflow
   `.github/workflows/product-agent-secret-consumption.yml` maps them to the
   Product Host env names above. Secret values are never printed, logged,
   exported or committed; only non-disclosing presence is reported.
5. Apply the additive migration after independent review:
   `mcp/product-host/migrations/20261224_google_integrations.sql` with the
   authorized operator/controller. Rollback:
   `mcp/product-host/migrations/20261224_google_integrations_rollback.sql`.

When the four environment variables are absent the API reports
`configured:false` and the Product Web panel stays unavailable; partial or unsafe
configuration refuses startup. The existing Supabase sign-in configuration and
legacy Cloudflare worker credentials are not evidence of this integration's
live client configuration. The legacy worker's `GOOGLE_CLIENT_ID` /
`GOOGLE_CLIENT_SECRET` and `drive.file` scope are a separate flow and are not
read or reused by Product Host.

Official references: [Google OAuth 2.0 for web server applications](https://developers.google.com/identity/protocols/oauth2/web-server),
[Calendar API scopes](https://developers.google.com/workspace/calendar/api/auth),
and [Tasks API scopes](https://developers.google.com/workspace/tasks/auth).

## Security and failure behaviour

- Consent is started only from the Product Web calendar/integration panel. The
  opaque OAuth state is AES-256-GCM encrypted, short-lived, user-bound and uses
  PKCE S256.
- Access/refresh tokens are AES-256-GCM encrypted with an owner-bound AAD before
  reaching PostgREST. Every Supabase call uses the caller's token; forced RLS
  restricts rows to `auth.uid()`. Neither the browser nor logs receive Google
  tokens, authorization codes, the client secret or the token key.
- Calendar/event ids are deterministic per user + idempotency key; task writes
  use the owner-scoped idempotency ledger. Google 429/5xx responses are retried
  boundedly; 401 refreshes once; `invalid_grant` marks `needs_reconnect`.
- Disconnect calls Google's revocation endpoint before deleting the local row.
  A Google outage keeps the row for retry. It never deletes Google events or
  canonical Product records.
- Known limit: Google Tasks has no client-supplied id, so a retry after an
  ambiguous provider 5xx can duplicate that task. Calendar writes are protected
  by the deterministic event id.

## Live verification after owner provisioning

Use an approved test Google account only:

1. Sign in to Product normally; verify no Calendar/Tasks consent appears during
   sign-in or registration.
2. From the Google integration panel, press connect, grant the four scopes, and
   verify exactly one `Żar i Szlif` calendar and one `Żar i Szlif` task list exist.
3. Reconnect and verify no duplicate calendar/list is created.
4. Create an event with an IANA timezone (for example `Europe/Warsaw`) and a task
   with a due date; verify they appear in the dedicated Google calendar/list.
5. Retry the same request with the same idempotency key; verify one provider entry.
6. Disconnect; verify the Google grant is revoked and the connection disappears,
   while existing Google entries remain.
7. Negative checks: deny consent, revoke in Google Account settings, wrong user
   session/state, expired session, invalid timezone, and disconnected state.
