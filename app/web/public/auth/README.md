# Product Web sign-in (`/auth/`)

First-party sign-in / sign-out page for the Product Supabase project, plus
the shared session adapter other Product Web modules import.

## Route

- `/auth/` serves `index.html` (static, no build step, copied to `dist/auth/`).
- `config.json` is rendered at build time from two Docker build arguments,
  `PRODUCT_SUPABASE_URL` and `PRODUCT_SUPABASE_PUBLISHABLE_KEY` (both empty by
  default). The same validated configuration is written to
  `/auth/config.json` and `/oauth/consent/config.json`:
  `{ "supabaseUrl": "https://…", "supabaseAnonKey": "sb_publishable_…" }`.
  Empty values mean "not configured": the page fails closed and shows
  `Strona logowania nie jest skonfigurowana.` Nothing else is rendered.
  A partial configuration, an unexpected or non-HTTPS (except loopback)
  origin, a malformed key or a secret/service-role key fails the build; the
  values are never printed.
- Only the reviewed Product Supabase HTTPS origin (`PRODUCT_SUPABASE_ORIGIN`)
  or HTTP loopback for isolated development/tests, and a **publishable** key
  (`sb_publishable_…`) or legacy `anon` JWT are accepted. Arbitrary HTTPS
  origins, malformed keys, secret keys (`sb_secret_…`) and `service_role`
  JWTs are rejected.
- `window.supabase` comes from the vendored official SDK
  (`vendor/supabase-js-2.120.1.js`).

## Shared session contract (`session.js`)

The official SDK persists the Product session in `localStorage` under
`sb-r2gnunvpkqwmuew1tupbf7lx-auth-token` (`SUPABASE_SESSION_KEY`) as JSON with
`access_token`, `refresh_token`, `expires_at` (Unix **seconds**) and `user`.
That key is the integration point for the rest of Product Web: read it
through `readProductSession(storage, now)`, never by naming the key yourself.

ES module exports:

| Export | Purpose |
| --- | --- |
| `PRODUCT_SUPABASE_PROJECT_REF` | Canonical Product Supabase project ref |
| `SUPABASE_SESSION_KEY` | Exact localStorage key of the Product session |
| `SESSION_REFRESH_SKEW_MS` | 30 s refresh window before expiry |
| `PRODUCT_SUPABASE_ORIGIN` | Reviewed public origin of the Product Supabase gateway |
| `parseSupabaseOrigin(value)` | Reviewed Product origin or loopback HTTP origin, else `null` |
| `isSecretKey(value)` / `parsePublishableKey(value)` | Normalize, then reject secret keys and accept only publishable/anon keys |
| `parseAuthConfig(raw)` | `{ supabaseUrl, supabaseAnonKey }` or `null` |
| `parseStoredSession(raw)` | SDK session JSON (or legacy array) or `null` |
| `isProductProjectToken(accessToken)` | Rejects a JWT that names another project |
| `readProductSession(storage, now)` | Validated Product session or `null` |
| `clearProductSession(storage)` | Removes only the Product key |
| `createProductAuthClient({ sdk, config, storage, fetchImpl })` | Official SDK client pinned to the Product key |
| `ensureProductSession(client, { storage, now, skewMs })` | Existing session, refreshed near expiry, cleared on failure |
| `signOutProduct(client, storage)` | SDK sign-out, then always clears the Product key |

`expires_at` is in seconds. A stored session is validated against the Product
project *before* the SDK can adopt it, so a token copied from another project
under the Product key is rejected and removed. Sign-out touches only the
Product key, never another project's or the panel OAuth session.

Draft uploads, passwords and tokens are never rendered; the page shows the
signed-in e-mail only.

## Google sign-in (`signInWithOAuth`)

The page starts Google sign-in with `client.auth.signInWithOAuth({ provider:
"google", options: { redirectTo: <canonical /auth/>, skipBrowserRedirect: true } })`
and then navigates to the returned Supabase `/auth/v1/authorize` URL itself.
`createProductAuthClient` pins `flowType: "pkce"` and `detectSessionInUrl:
false`, so the return redirect is completed by the page through
`parseOAuthCallback` (bounded `?code=` / `?error=` parsing) and
`exchangeCodeForSession`, and the spent parameters are removed from the URL with
`history.replaceState`. An `access_denied` redirect shows a cancellation
message; a malformed code is rejected before any token request. Google is not a
separate account system: Supabase Auth links it to the same `auth.users` row by
verified e-mail.

Required configuration lives outside this repository (owner: the Product
Supabase/Auth configuration owner):

- Supabase Dashboard → Authentication → Providers → Google: enabled with the
  Google OAuth client ID and secret.
- The Google OAuth client (Google Cloud Console, type "Web application") must
  list the owner-selected panel callback as an authorized redirect URI:
  `https://panel.zariszlif.pl/auth/v1/callback`. The Product Web nginx route
  proxies it unchanged to the GoTrue callback
  `<PRODUCT_SUPABASE_ORIGIN>/auth/v1/callback` (see
  `docs/ops/product-auth-callback.md`).
- Supabase Dashboard → Authentication → URL Configuration: the Site URL and the
  redirect allowlist must include the panel's `/auth/` page
  (`https://panel.zariszlif.pl/auth/` in production).

No Google or Supabase secret is stored in this repository or served to the
browser: the page only uses the public URL and publishable key from
`config.json`.
