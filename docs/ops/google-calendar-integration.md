# Optional Google Calendar integration (ZARI-834)

Scope: `jtrtdhrst/zar-i-szlif`, Product Web + Product Host (`mcp/product-host`).
The per-user integration creates events only in an app-created secondary calendar
named **Żar i Szlif**. It does not request full Calendar or Drive access and does
not change Product sign-in.

## Product sign-in and Google API authorization are separate

- Product Web's Google sign-in calls Supabase GoTrue's Google provider without
  explicit `scopes` or `queryParams`; effective sign-in scopes depend on external
  Supabase Auth configuration and are **NOT_VERIFIED** from source.
- After Product sign-in, an explicit Connect action starts a separate Google
  authorization-code + PKCE flow through Product Host. The Product session
  authenticates integration endpoints; the Google grant is used only for
  Calendar and does not create or replace the Product session.
- The integration callback is
  `https://panel.zariszlif.pl/integrations/google/callback/`.
- The request uses `include_granted_scopes=false`. Product MCP protected-resource
  scopes are separate and are not Google API scopes.

## Requested Google API scopes

- `openid` and `email` identify the linked Google account.
- `https://www.googleapis.com/auth/calendar.app.created` permits creating
  secondary calendars and managing events on those calendars. The service
  creates a secondary Żar i Szlif calendar and writes events to its returned ID.
  Primary or arbitrary existing calendars would require a separately reviewed
  broader scope.

No full `calendar`, `calendar.events`, or Drive scope is requested.

## Owner-provisioned external configuration

1. Use a Google OAuth web client for the direct integration flow. A dedicated
   client is optional isolation. An existing Web client can be reused only if
   the exact callback below is registered and Product Host has authorized secure
   access to its client ID and secret.
2. Register
   `https://panel.zariszlif.pl/integrations/google/callback/`.
3. Enable the Google Calendar API for that project.
4. Bind Product Host environment variables (values are secrets, never committed
   or logged): `GOOGLE_INTEGRATION_CLIENT_ID`,
   `GOOGLE_INTEGRATION_CLIENT_SECRET`, `GOOGLE_INTEGRATION_TOKEN_KEY` (32 random
   bytes as base64url, base64 or hex), and optionally
   `GOOGLE_INTEGRATION_REDIRECT_URI` if the exact URI differs.

When these variables are absent the API reports `configured:false`; partial or
unsafe configuration refuses startup. Supabase sign-in configuration and legacy
Cloudflare worker credentials do not establish this integration's live
configuration. The legacy worker's `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`
and `drive.file` scope are separate and are not reused by Product Host.

Official references: [Google OAuth 2.0 for web server applications](https://developers.google.com/identity/protocols/oauth2/web-server)
and [Calendar API scopes](https://developers.google.com/workspace/calendar/api/auth).

## Security and failure behaviour

- Consent starts only from the Product Web integration panel. OAuth state is
  short-lived, user-bound, AES-256-GCM encrypted and uses PKCE S256.
- Access/refresh tokens are encrypted with owner-bound AAD before reaching
  PostgREST. Every Supabase call uses the caller's token; forced RLS restricts
  rows to `auth.uid()`. The browser and logs never receive Google tokens,
  authorization codes, the client secret or token key.
- Calendar event IDs are deterministic per user and idempotency key. Google
  429/5xx responses retry boundedly; 401 refreshes once; `invalid_grant` marks
  `needs_reconnect`.
- Disconnect revokes Google's grant before deleting the local connection. A
  Google outage keeps the row for retry. Disconnect never deletes Google events
  or canonical Product records.
- The existing migration retains its historical task-list column and write-kind
  constraint so existing data is preserved; Calendar-only application code
  neither reads nor writes that legacy field/kind. No destructive cleanup is
  included.

## Live verification

Live consent and Calendar writes remain **NOT_VERIFIED** until the owner
authorizes the integration configuration and registers the redirect URI. After
that, use an approved Google account:

1. Sign in normally; verify no integration consent appears during sign-in.
2. Connect from the integration panel and verify exactly one Żar i Szlif
   secondary calendar is created.
3. Reconnect and verify the calendar is reused.
4. Create a Calendar event with an IANA timezone and verify it in Google.
5. Retry the same request with its idempotency key and verify one event.
6. Disconnect; verify the grant is revoked and local connection disappears,
   while existing Google events remain.
7. Verify denied consent, wrong user/session/state, expired session, invalid
   timezone, and disconnected-state handling.
