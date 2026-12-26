# Self-hosted deployment of the static frontend (Coolify).
#
# Stage 1 builds the static frontend artifact (`node panel/scripts/build-static.mjs` ->
# `panel/dist`), stage 2 serves that artifact with nginx. The
# runtime container is a plain static site: no API, OAuth or MCP runtime lives
# here — those stay on the Cloudflare Worker.
#
# Node 24 mirrors .github/workflows/ci.yml.

FROM node:24-bookworm-slim AS build

WORKDIR /app

# The whole tree is copied before install: `npm ci` runs the root `prepare`
# script (scripts/install-git-hooks.mjs), which must exist in the context.
COPY . .

# Public Supabase client configuration for /auth/ and /oauth/consent/.
# Both default to empty, which keeps the pages fail-closed. Never pass a
# secret or service-role key: the build rejects it.
ARG PRODUCT_SUPABASE_URL=""
ARG PRODUCT_SUPABASE_PUBLISHABLE_KEY=""
# Published Plasmic panel rendered to /panel-login/. Only non-secret
# selectors are build args. The project token is a BuildKit secret, never an
# ARG or ENV. Coolify matches the secret id to the exact case-sensitive
# variable name:
#   docker build --secret id=PRODUCT_PLASMIC_API_TOKEN,src=<protected file>
# Without the secret the page keeps the /auth/ fallback.
ARG PRODUCT_PLASMIC_PROJECT_ID=""
ARG PRODUCT_PLASMIC_COMPONENT=""
ARG PRODUCT_PLASMIC_REVISION=""

# Dev dependencies are required: the app build also type-checks app/plugin.
RUN npm ci --include=dev

# Fail a production deploy before replacing the healthy container unless
# the full product build/test contract succeeds. No Worker is deployed here.
RUN npm run lint && npm run typecheck && npm test

# Produces panel/dist (index.html + kompas-logo.png). The Plasmic project
# token, when configured, arrives only as a BuildKit secret file.
# Coolify skips its build-secret injection on RUN lines that already mount a
# secret, so mount the public Supabase inputs explicitly with the exact
# secret ids Coolify uses. Secret values take precedence; the build-arg
# defaults remain the fallback for CI/local builds and fail-closed empty.
RUN --mount=type=secret,id=PRODUCT_PLASMIC_API_TOKEN \
    --mount=type=secret,id=PRODUCT_SUPABASE_URL,env=SECRET_PRODUCT_SUPABASE_URL \
    --mount=type=secret,id=PRODUCT_SUPABASE_PUBLISHABLE_KEY,env=SECRET_PRODUCT_SUPABASE_PUBLISHABLE_KEY \
    PRODUCT_PLASMIC_API_TOKEN_FILE=/run/secrets/PRODUCT_PLASMIC_API_TOKEN \
    sh -c 'export PRODUCT_SUPABASE_URL="${SECRET_PRODUCT_SUPABASE_URL:-$PRODUCT_SUPABASE_URL}" PRODUCT_SUPABASE_PUBLISHABLE_KEY="${SECRET_PRODUCT_SUPABASE_PUBLISHABLE_KEY:-$PRODUCT_SUPABASE_PUBLISHABLE_KEY}"; node panel/scripts/build-static.mjs'

# The official nginx entrypoint writes the exact runtime SOURCE_COMMIT into
# the served static artifact; it is present even when Coolify excludes source
# commit from Docker build args (its default).
# Runtime readiness regression (KOMAA-1558). Serve the built artifact with the
# exact committed nginx config and drive it over real HTTP before the image is
# produced. CI builds this stage, so a route/content-type/redirect drift fails
# the build instead of shipping silently.
#
# Debian nginx package invokes service startup during install unless a policy
# forbids it; our smoke starts nginx explicitly, exactly once. Keep this policy
# local to the disposable build stage and remove it after installation.
# Coolify may run BuildKit on the host network, where production binds port 80.
# Rebind only the disposable smoke test to loopback:18999, never the runtime.
#
# KOMAA-1565: the rebind must happen exactly once and no enabled nginx config
# may still listen on :80; the guards below fail the build otherwise.
#
# ZARI-540: the smoke runs twice over real HTTP — first with no
# __release.json (explicit no-store 404, never the SPA shell), then with an
# entrypoint-shaped fixture file (required 200 application/json, no-store).
#
# ZARI-741: a third run points the exact Google callback route at a loopback
# GoTrue fixture and checks query/redirect/cookie pass-through, stripped
# panel cookies and caller credentials, non-callback fallback, safe failure
# when the upstream is gone, and that the OAuth code/state never reach the
# access log. Only the smoke copy rewrites the reviewed upstream origin.
RUN printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d \
    && chmod +x /usr/sbin/policy-rc.d \
    && apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends nginx \
    && rm -f /usr/sbin/policy-rc.d \
    && rm -rf /var/lib/apt/lists/* \
    && rm -f /etc/nginx/sites-enabled/default \
    && mkdir -p /usr/share/nginx/html \
    && cp -a panel/dist/. /usr/share/nginx/html/ \
    && sed -e 's/^    listen 80;$/    listen 127.0.0.1:18999;/' -e 's#proxy_pass https://supabase-staging.51.89.174.58.sslip.io;#proxy_pass http://127.0.0.1:18741;#' ops/coolify/nginx.conf > /etc/nginx/conf.d/healthz.conf \
    && test "$(grep -c 'listen 127.0.0.1:18999;' /etc/nginx/conf.d/healthz.conf)" -eq 1 \
    && test "$(grep -c 'listen 80;' /etc/nginx/conf.d/healthz.conf)" -eq 0 \
    && test "$(grep -c 'proxy_pass http://127.0.0.1:18741;' /etc/nginx/conf.d/healthz.conf)" -eq 1 \
    && ! grep -rqsE 'listen[[:space:]]+80([[:space:]]|;)' /etc/nginx/conf.d /etc/nginx/sites-enabled \
    && nginx -t \
    && nginx \
    && node scripts/coolify-healthz-smoke.mjs http://127.0.0.1:18999 \
    && zero40=$(printf '0%.0s' $(seq 1 40)) \
    && printf '{"commit":"%s","source":"jtrtdhrst/zar-i-szlif"}\n' "$zero40" > /usr/share/nginx/html/__release.json \
    && RELEASE_PROVENANCE_REQUIRED=1 EXPECTED_RELEASE_SHA="$zero40" node scripts/coolify-healthz-smoke.mjs http://127.0.0.1:18999 \
    && AUTH_CALLBACK_UPSTREAM_PORT=18741 NGINX_ACCESS_LOG=/var/log/nginx/access.log node scripts/coolify-healthz-smoke.mjs http://127.0.0.1:18999 \
    && nginx -s quit

FROM nginx:alpine AS runtime

COPY --from=build /app/panel/dist /usr/share/nginx/html
COPY ops/coolify/nginx.conf /etc/nginx/conf.d/default.conf
COPY ops/coolify/40-release-provenance.sh /docker-entrypoint.d/40-release-provenance.sh
RUN chmod +x /docker-entrypoint.d/40-release-provenance.sh

LABEL org.zariszlif.release-gate="multica-native-20261112"

EXPOSE 80

# Source-path webhook deployment test: 2026-11-02, no runtime behavior change.

# No-op Coolify GitHub webhook deployment canary — 2026-11-03.
