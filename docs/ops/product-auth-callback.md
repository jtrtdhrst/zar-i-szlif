# Product panel Google OAuth callback

Date: 2026-12-23 (ZARI-741). Scope: `jtrtdhrst/zar-i-szlif`.

## Owner-selected callback

Google OAuth redirect URI, exact:

```
https://panel.zariszlif.pl/auth/v1/callback
```

It must reach the existing Product Supabase GoTrue callback at

```
https://supabase-staging.51.89.174.58.sslip.io/auth/v1/callback
```

The Product Supabase origin is the reviewed `PRODUCT_SUPABASE_ORIGIN` in
`app/web/public/auth/session.js`; the nginx route and that client constant are
kept equal by `tests/coolify-healthz.test.mjs`.

## Where the route lives, and why

`panel.zariszlif.pl` is Product Web, served by this repository's nginx image
(`ops/coolify/nginx.conf`, Coolify application `k0vwdsjazxguvgmh4qixjgxn`).
Observed 2026-12-23:

- the host resolves to the Coolify ingress (`51.89.174.58`) and answers with
  `server: nginx/1.31.11` behind Caddy; `/auth/` is the static sign-in page;
- the zariszlif.pl zone is on Cloudflare DNS, but the panel record is
  DNS-only, so no Cloudflare Worker is in front of the host;
- the panel Worker configurations (`app/cloudflare-worker/wrangler.panel.jsonc`)
  bind `panel.kompaszbiorek.pl` and `mcp-kompas.kompaszbiorek.pl`, not
  `panel.zariszlif.pl`.

A Worker route therefore cannot serve the owner-selected URI today. The
smallest change that actually makes the URI reach GoTrue is one exact-match
location in the Product Web nginx configuration. `app/cloudflare-worker`
(PR #264) is untouched, so there is no branch or merge coordination.

## Route contract

`location = /auth/v1/callback` only:

- forwards the exact path and query string unchanged;
- proxies to the single reviewed Supabase origin, never a value from the
  request, so it cannot become an open proxy;
- presents `Host: supabase-staging.51.89.174.58.sslip.io` upstream and clears
  `X-Forwarded-Host`, so GoTrue does not believe it is serving the panel host;
- strips `Authorization`, `apikey` and `Cookie`: panel credentials and cookies
  are not handed to Supabase;
- keeps GoTrue's status, `Location`, `Set-Cookie`, body and content type
  (`proxy_redirect off`);
- verifies the upstream certificate against the system CA bundle (SNI on,
  depth 4: leaf -> intermediate -> cross-signed root);
- writes no access log, and no error log at request level, for this path: the
  OAuth `code` and `state` never reach the logs;
- is `no-store`.

Every other path is unchanged: `/auth/` stays the static sign-in page, the SPA
fallback still serves unknown paths, and `/panel` is retired to that same
fallback (see below).

## Branding and retired legacy panel (ZARI-771)

- The current public brand is **Żar i Szlif**. Code-owned auth and consent
  surfaces (`/auth/`, `/oauth/consent/`, `/panel-login/` fallback and Product
  MCP consent) render the text brand and do not use the legacy compass logo.
  No new logo asset is invented; Designer owns the published Plasmic design.
- The historical `/panel` and `/panel/*` redirects to the obsolete
  `panel.kompaszbiorek.pl` host are removed from the Product Web nginx config.
  Old paths now serve the current Product Web SPA fallback.
- The Product MCP Google login uses the shared handler with Żar i Szlif server
  info and identity-only scopes (`openid email profile`); no Drive/Calendar
  scope is requested for login.
- A published Plasmic panel containing the legacy `Kompas Zbiórek` brand is
  rejected by the safe-panel guard, so `/panel-login/` keeps its branded
  fallback (with `/auth/` still reachable) until Designer republishes the
  design. Rollback: revert this change and redeploy the previous Product Web
  image; no data, DNS or Supabase setting changes.

## External configuration (owner)

The owner of the Google/Supabase settings is the Product Supabase/Auth
configuration owner; no secret belongs in this repository or issue.

1. Google Cloud Console OAuth client: authorized redirect URI exactly
   `https://panel.zariszlif.pl/auth/v1/callback`.
2. Supabase Auth: the Google provider redirect configuration and URL
   allowlist must accept the return to `https://panel.zariszlif.pl/auth/`.
3. The matching Google client must be configured before real consent can
   succeed. Real Google consent is **NOT_RUN** until then.

## Verification

Local/CI: the build-stage smoke in `ops/coolify/Dockerfile` runs the committed
nginx config with a loopback GoTrue fixture and checks query, redirect, cookie,
header stripping, non-callback fallback, safe failure (502, never the SPA) and
the log guarantee.

After deployment, a harmless request (no real OAuth code) must return GoTrue's
own missing-state answer instead of the SPA shell:

```
curl -sS -D - -o /dev/null https://panel.zariszlif.pl/auth/v1/callback
# expect: 303, Location: http://supabase-staging.51.89.174.58.sslip.io?error=...
#         error_code=bad_oauth_callback (upstream semantics, preserved)
```

A real Google consent round trip remains **NOT_RUN** until the owner
configures the matching client.

## Missing configuration and safe failure

There is no runtime configuration for the upstream: it is a reviewed public
constant. A missing or unresolvable upstream is therefore a startup/deploy
failure, not a silent proxy, and an unreachable GoTrue yields `502` for this
path only (never the SPA shell). This is the applicable N/A reason for the
"missing configuration" case.

## Rollback

Revert the commit and redeploy the previous Product Web image through Coolify.
No data, Supabase setting or credential is changed by this route.
