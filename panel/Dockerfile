# syntax=docker/dockerfile:1.10
# Owned build context: panel/ (NEVER repository /).
# Explicit shared inputs: --build-context registry=./registry --build-context config=./ops/coolify
# Production promotion remains gated; do not deploy raw PR commits.
FROM node:24-bookworm-slim AS web-build
WORKDIR /workspace/app
COPY . ./panel
COPY --from=registry / /workspace/registry/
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
# Coolify skips its build-secret injection on RUN lines that already mount a
# secret, so mount the public Supabase inputs explicitly with the exact
# secret ids Coolify uses. Secret values take precedence; the build-arg
# defaults remain the fallback for CI/local builds and fail-closed empty.
RUN --mount=type=secret,id=PRODUCT_PLASMIC_API_TOKEN \
    --mount=type=secret,id=PRODUCT_SUPABASE_URL,env=SECRET_PRODUCT_SUPABASE_URL \
    --mount=type=secret,id=PRODUCT_SUPABASE_PUBLISHABLE_KEY,env=SECRET_PRODUCT_SUPABASE_PUBLISHABLE_KEY \
    PRODUCT_PLASMIC_API_TOKEN_FILE=/run/secrets/PRODUCT_PLASMIC_API_TOKEN \
     sh -c 'export PRODUCT_SUPABASE_URL="${SECRET_PRODUCT_SUPABASE_URL:-$PRODUCT_SUPABASE_URL}" PRODUCT_SUPABASE_PUBLISHABLE_KEY="${SECRET_PRODUCT_SUPABASE_PUBLISHABLE_KEY:-$PRODUCT_SUPABASE_PUBLISHABLE_KEY}"; node panel/scripts/build-static.mjs && test -s panel/dist/index.html'

FROM nginx:alpine AS runtime
COPY --from=web-build /workspace/app/panel/dist/ /usr/share/nginx/html/
COPY --from=config /nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=config /40-release-provenance.sh /docker-entrypoint.d/40-release-provenance.sh
RUN chmod +x /docker-entrypoint.d/40-release-provenance.sh
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -q -O - http://127.0.0.1/healthz | grep -qx ok || exit 1
