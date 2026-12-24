# Optional Google Calendar and Tasks integration (ZARI-772)

Scope: `jtrtdhrst/zar-i-szlif`, Product Web + Product host (`mcp/product-host`).
This integration is opt-in per user and creates only entries in an app-created
secondary calendar and task list named **Żar i Szlif**. It does not request full
Google Calendar or Drive access and does not change sign-in.

## Existing OAuth configuration verified in source

- Product sign-in uses Supabase GoTrue Google provider with callback
  `https://panel.zariszlif.pl/auth/v1/callback` (ZARI-722 / ZARI-741). That client
  and Supabase configuration are untouched.
- The legacy Cloudflare worker (`app/cloudflare-worker`) uses separate
  `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` with `drive.file` for its own
  MCP/Picker flow. This integration neither reads nor reuses those credentials.
- No dedicated Google integration OAuth client credentials exist in the
  repository or in task-local environment. Real consent and real Calendar/Tasks
  writes are therefore **NOT_VERIFIED** until the owner provisions them.

## Owner-provisioned external configuration

1. Create or select a dedicated Google OAuth web client (or dedicated client
   credentials for this purpose). Do not reuse the Supabase sign-in client secret
   or the legacy MCP worker client.
2. Authorized redirect URI, exact:
   `https://panel.zariszlif.pl/integrations/google/callback/`
3. Enable Google Calendar API and Google Tasks API for that Google Cloud project.
4. Bind these Product host environment variables (values are secrets, never
   committed or logged):
   - `GOOGLE_INTEGRATION_CLIENT_ID`
   - `GOOGLE_INTEGRATION_CLIENT_SECRET`
   - `GOOGLE_INTEGRATION_TOKEN_KEY` — 32 random bytes as base64url, base64 or 64
     hex characters (generate locally and keep out of output)
   - optionally `GOOGLE_INTEGRATION_REDIRECT_URI` if the exact URI differs
5. Apply the additive migration after independent review:
   `mcp/product-host/migrations/20261224_google_integrations.sql` with the
   authorized operator/controller. Rollback:
   `mcp/product-host/migrations/20261224_google_integrations_rollback.sql`.

When the four environment variables are absent the API reports
`configured:false` and the Product Web panel stays unavailable; partial or unsafe
configuration refuses startup.

## Requested scopes

- `openid`, `email` — identify the connected Google account (`sub`, optional email
  display); not used for Product sign-in.
- `https://www.googleapis.com/auth/calendar.app.created` — create a secondary
  calendar owned by the user and insert events in it.
- `https://www.googleapis.com/auth/tasks` — create/reuse a dedicated task list
  and insert tasks.

No `calendar`, `calendar.events`, `drive.file`, offline background scan or service
account is used.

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
