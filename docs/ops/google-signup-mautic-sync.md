# Google signup in Product Web + Mautic contact sync

Date: 2026-12-23 (ZARI-722). Scope: `jtrtdhrst/zar-i-szlif`.

## What the source implements

- `app/web/public/auth/` (Product Web sign-in page): a "Kontynuuj z Google"
  button starts Supabase `signInWithOAuth({ provider: "google" })` against the
  existing Product Supabase project. The client is pinned to the PKCE flow;
  the return redirect (`?code=…` / `?error=…`) is parsed by
  `parseOAuthCallback`, exchanged with `exchangeCodeForSession`, and removed
  from the address bar. Password sign-in, the shared session key and sign-out
  are unchanged. An existing e-mail keeps its Supabase identity; Google is
  linked to the same `auth.users` row by Supabase Auth, not a second account
  system.
- Fixed Plasmic entry and return: `/auth/?provider=google` starts the same
  Google flow automatically, once, and only after the public Auth
  configuration loaded and the stored-session check found no session. Any
  other `provider` value is ignored, and an OAuth callback, error redirect or
  existing session never auto-starts (no loop). The OAuth `redirect_to` is the
  fixed canonical `/auth/` URL; a successful PKCE exchange returns to the
  Product panel at the fixed same-origin `/` (a `redirect_to` query parameter
  is never read), while a rejected exchange stays on the page. ZARI-724 owns
  the Plasmic anchor (`https://panel.zariszlif.pl/auth/?provider=google`) and
  ZARI-740 the panel host integration.
- `app/cloudflare-worker/src/mautic.ts`: server-side Mautic contact upsert for
  verified registrations. The dedupe search is parsed strictly: a malformed
  body, a missing/ambiguous identity or a returned contact whose normalized
  e-mail differs from ours fails closed and is retried; it is never treated as
  "no contact" and never falls through to a blind create. The create response
  must prove the contact id and the exact e-mail, otherwise the retry's search
  is the readback. It writes **no** segment, tag or e-mail, so contact creation
  is not marketing consent. Failures are kept in the worker KV outbox under a
  deterministic per-e-mail key and retried by the scheduled handler with
  exponential backoff (1 min … 6 h, 12 attempts); 429/5xx/network are retried,
  4xx auth/validation failures are dropped. Entries carry the e-mail only and
  logs mask it.
- Registration input: `POST /api/registration/mautic`, a Supabase
  `auth.users` webhook authenticated by `x-mautic-webhook-secret`. It accepts
  only `auth.users` `INSERT`/`UPDATE` for a confirmed e-mail and syncs only the
  transition into a confirmed account: an INSERT that is already confirmed, or
  the UPDATE that first sets the confirmation (`old_record` unconfirmed). Every
  later UPDATE (login `last_sign_in_at`, metadata, already-confirmed rows) is
  acknowledged with `queued:false` and never writes the outbox or resets a
  pending retry. An unconfirmed registration is acknowledged and not synced.
  The worker's Google OAuth callback is a login path that can run for existing
  users and carries no trusted new-registration signal, so it does not trigger
  the Mautic sync. While `MAUTIC_ONBOARDING_ENABLED` is not `true` the webhook
  writes no KV entry and makes no Mautic request (`queued:false`).
- Inert by default: `MAUTIC_ONBOARDING_ENABLED=false` means zero requests and
  zero KV writes.

## Verified locally

- `npm --prefix app run test` — all Product Web suites pass, including the new
  OAuth cases: authorize URL, PKCE state under the Product key only, callback
  exchange, missing-verifier failure, `access_denied`, malformed code.
- `npm --prefix app/cloudflare-worker run test` — 51 tests pass, including 20
  Mautic cases (dedupe, blind-create prevention, retry/backoff, permanent
  denial, webhook secret and payload denials).
- `npm run lint`, `npm run typecheck`, root `node --test tests/*.test.mjs`
  (111 pass) and `node scripts/ci-path-coverage.mjs` pass.

## External configuration still required (not verifiable from this checkout)

Owner of the Google/Supabase settings: the Product Supabase/Auth configuration
owner (the workspace owner; MCP Engineer only when that role has scoped
Supabase configuration). Owner of Mautic: the Mautic infrastructure owner.

1. Google Cloud Console → APIs & Services → Credentials → OAuth client
   ("Web application"):
   - Authorized redirect URI (exact, owner-selected in ZARI-741):
     `https://panel.zariszlif.pl/auth/v1/callback` — the Product Web nginx
     route proxies it unchanged to the GoTrue callback
     `https://supabase-staging.51.89.174.58.sslip.io/auth/v1/callback`
     (see `docs/ops/product-auth-callback.md`).
   - Authorized JavaScript origin: none for this redirect flow. Add
     `https://panel.zariszlif.pl` only if a Google popup/One Tap flow is
     introduced later.
2. Supabase Dashboard → Authentication → Providers → Google: enable and paste
   that client's ID and secret.
3. Supabase Dashboard → Authentication → URL Configuration: Site URL
   `https://panel.zariszlif.pl/` and redirect allowlist entry
   `https://panel.zariszlif.pl/auth/`. Verify that Google sign-in with an
   e-mail that already has a password account resolves to the existing user
   (identity linking) instead of creating a duplicate.
4. Supabase registration → worker webhook (operator SQL or dashboard webhook on
   `auth.users`): POST to
   `https://<cloudflare-worker-host>/api/registration/mautic` with
   `x-mautic-webhook-secret`, body
   `{ "type": "INSERT"|"UPDATE", "schema": "auth", "table": "users", "record": { "email": "…", "email_confirmed_at": "…" } }`.
   The worker host must be reachable from Supabase; the trigger is
   operator-owned and is not shipped applied by this repository.
5. Cloudflare Worker secrets (never source): `MAUTIC_BASE_URL` (the existing
   Mautic origin), `MAUTIC_USERNAME`, `MAUTIC_PASSWORD` (existing Mautic API
   identity), `MAUTIC_WEBHOOK_SECRET`. Then set
   `MAUTIC_ONBOARDING_ENABLED=true` in the worker vars only after a TEST
   contact readback. The code supports the existing Basic-auth identity only.
   Before enabling, the Mautic infrastructure owner must verify the approved
   integration identity and whether Basic auth is supported (ZARI-747). If it
   is not, a scoped OAuth client-credentials change plus a fresh review is
   required; no speculative OAuth path is shipped here.

## Not verified

- A real Google consent round trip needs an authorized test identity and the
  configured Supabase provider; none was available to this task.
- A real Mautic contact create/readback needs the Mautic API identity; none is
  available to this task. The upsert is proven only against a controlled HTTP
  fixture.
- Mautic's actual unique-identifier behavior for contacts (whether the live
  instance guarantees one contact per e-mail) is not verifiable from this
  checkout. No extra serialization mechanism was added: the outbox key
  collapses events per e-mail and the upsert is find-then-create with exact
  e-mail verification. If live verification shows duplicates are possible, the
  smallest native serialization (for example a Durable Object per e-mail) is
  the next step.
- The Supabase webhook trigger and the Cloudflare deployment are external
  configuration; their live behavior is unverified until the owners apply and
  read back steps 1–5.

## Rollback

- Set `MAUTIC_ONBOARDING_ENABLED=false` (stops requests and retries) and
  remove the Supabase webhook/trigger.
- Remove the Google provider in Supabase and the Google OAuth client; the
  password form and stored sessions are unaffected.
- No database object is created by the source changes, so no migration
  rollback is needed.
