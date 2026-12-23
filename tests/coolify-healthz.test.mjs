import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const conf = readFileSync(
  new URL("../ops/coolify/nginx.conf", import.meta.url),
  "utf8",
);

test("/healthz is an exact-match text/plain readiness route", () => {
  const block = conf.match(/location\s+=\s*\/healthz\s*\{([\s\S]*?)\}/);
  assert.ok(block, "missing exact `location = /healthz` block");
  assert.match(block[1], /default_type\s+text\/plain;/);
  assert.match(block[1], /return\s+200\s+"ok\\n";/);
});

test("/healthz has no prefix or regex location that could catch /healthz/extra", () => {
  const healthzLocations = [
    ...conf.matchAll(/location\s+([^\n{]*?)\s*\/healthz\b/g),
  ];
  assert.equal(healthzLocations.length, 1, "only one /healthz location expected");
  assert.equal(healthzLocations[0][1].trim(), "=");
});

// ZARI-741: the owner registered https://panel.zariszlif.pl/auth/v1/callback
// with Google. Product Web (this nginx) is what actually serves that host, so
// the exact GoTrue callback path is proxied here to the reviewed Product
// Supabase origin shared with the browser client.
const session = readFileSync(
  new URL("../app/web/public/auth/session.js", import.meta.url),
  "utf8",
);
const PRODUCT_SUPABASE_ORIGIN = session.match(
  /export const PRODUCT_SUPABASE_ORIGIN = "([^"]+)";/,
)?.[1];
const CALLBACK_UPSTREAM_HOST = PRODUCT_SUPABASE_ORIGIN
  ? new URL(PRODUCT_SUPABASE_ORIGIN).hostname
  : "";

test("/auth/v1/callback is the only proxied route and targets the reviewed Supabase origin", () => {
  assert.ok(PRODUCT_SUPABASE_ORIGIN, "session.js must declare PRODUCT_SUPABASE_ORIGIN");
  assert.match(PRODUCT_SUPABASE_ORIGIN, /^https:\/\/[a-z0-9.-]+$/i, "origin is https, host only");

  const authLocations = [...conf.matchAll(/location\s+([^\n{]*?)\s*\/auth\b/g)];
  assert.equal(authLocations.length, 1, "only one /auth location expected");
  assert.equal(authLocations[0][1].trim(), "=", "the callback route must be exact-match");

  const proxyPasses = [...conf.matchAll(/proxy_pass\s+([^;]+);/g)];
  assert.equal(proxyPasses.length, 1, "exactly one proxy_pass keeps the surface small");
  assert.equal(proxyPasses[0][1].trim(), PRODUCT_SUPABASE_ORIGIN);
  assert.doesNotMatch(proxyPasses[0][1], /\$/, "the upstream never comes from the request");
});

test("/auth/v1/callback preserves GoTrue semantics and keeps OAuth secrets out of logs", () => {
  const block = conf.match(/location\s+=\s*\/auth\/v1\/callback\s*\{([\s\S]*?)\}/);
  assert.ok(block, "missing exact `location = /auth/v1/callback` block");
  const body = block[1];
  assert.match(body, /access_log\s+off;/, "the OAuth code/state query must not be access-logged");
  assert.match(body, /error_log\s+\/dev\/null\s+crit;/, "upstream errors must not echo the request URI");
  assert.match(body, /proxy_redirect\s+off;/, "GoTrue's Location must pass through unchanged");
  assert.match(body, new RegExp(`proxy_set_header\\s+Host\\s+${CALLBACK_UPSTREAM_HOST.replaceAll(".", "\\.")};`));
  assert.match(body, /proxy_set_header\s+X-Forwarded-Host\s+"";/, "the panel host must not be forwarded");
  assert.match(body, /proxy_set_header\s+X-Forwarded-Proto\s+https;/);
  for (const header of ["Authorization", "apikey", "Cookie"]) {
    assert.match(
      body,
      new RegExp(`proxy_set_header\\s+${header}\\s+"";`),
      `${header} must not reach Supabase`,
    );
  }
  assert.match(body, /proxy_ssl_server_name\s+on;/);
  assert.match(body, /proxy_ssl_verify\s+on;/, "the upstream certificate must be verified");
  assert.match(body, /proxy_ssl_trusted_certificate\s+\/etc\/ssl\/certs\/ca-certificates\.crt;/);
  assert.match(body, /proxy_ssl_verify_depth\s+[2-9]\d*;/, "the GoTrue chain needs more than the default depth");
  assert.match(body, /add_header\s+Cache-Control\s+"no-store"\s+always;/);
});

test("/auth/ stays the static sign-in page and is not shadowed by the callback route", () => {
  const spa = conf.match(/location \/\s*\{([\s\S]*?)\}/);
  assert.ok(spa, "missing SPA fallback block");
  assert.doesNotMatch(spa[1], /auth/, "the SPA fallback must not redirect or proxy /auth/");
  assert.doesNotMatch(conf, /location\s+\^~\s+\/auth/);
  assert.doesNotMatch(conf, /location\s+~?\*?\s+\/auth\/v1\b/);
});

test("build-stage smoke isolates nginx from the host's port 80 (KOMAA-1565)", () => {
  const dockerfile = readFileSync(
    new URL("../ops/coolify/Dockerfile", import.meta.url),
    "utf8",
  );
  const buildStage = dockerfile.split("FROM nginx:alpine AS runtime")[0];
  assert.match(buildStage, /listen 127\.0\.0\.1:18999;/);
  assert.match(buildStage, /http:\/\/127\.0\.0\.1:18999/);
  assert.match(
    buildStage,
    /test "\$\(grep -c 'listen 127\.0\.0\.1:18999;' [^)]*\)" -eq 1/,
    "build stage must prove the rebind happened exactly once",
  );
  assert.match(
    buildStage,
    /test "\$\(grep -c 'listen 80;' [^)]*\)" -eq 0/,
    "build config must not keep a :80 listener",
  );
  assert.doesNotMatch(
    buildStage,
    /cp ops\/coolify\/nginx\.conf \/etc\/nginx\/conf\.d\/healthz\.conf/,
    "build stage must not start the committed :80 config directly",
  );
  assert.match(
    dockerfile,
    /COPY ops\/coolify\/nginx\.conf \/etc\/nginx\/conf\.d\/default\.conf/,
    "runtime image must still serve the committed config on :80",
  );
  assert.match(conf, /^\s*listen 80;/m, "runtime config must keep listening on :80");
});

test("/__release.json is an exact-match no-store route with fail-closed 404", () => {
  const block = conf.match(/location\s+=\s*\/__release\.json\s*\{([\s\S]*?)\}/);
  assert.ok(block, "missing exact `location = /__release.json` block");
  assert.match(block[1], /add_header\s+Cache-Control\s+"no-store"\s+always;/);
  assert.match(block[1], /try_files\s+\/__release\.json\s+=404;/);
});

test("/__release.json has no prefix or regex location that could catch subpaths", () => {
  const releaseLocations = [
    ...conf.matchAll(/location\s+([^\n{]*?)\s*\/__release\.json\b/g),
  ];
  assert.equal(releaseLocations.length, 1, "only one /__release.json location expected");
  assert.equal(releaseLocations[0][1].trim(), "=");
  // The SPA fallback must stay outside the provenance block: it may only
  // appear in `location /`, so a missing provenance file cannot return HTML.
  const spa = conf.match(/location \/\s*\{([\s\S]*?)\}/);
  assert.ok(spa, "missing SPA fallback block");
  assert.doesNotMatch(spa[1], /__release\.json/);
});

test("existing panel redirects and SPA fallback are preserved", () => {
  assert.match(
    conf,
    /location = \/panel\s*\{\s*return 302 https:\/\/panel\.kompaszbiorek\.pl\/panel;/,
  );
  assert.match(
    conf,
    /location \^~ \/panel\/\s*\{\s*return 302 https:\/\/panel\.kompaszbiorek\.pl\$request_uri;/,
  );
  assert.match(conf, /location \/\s*\{\s*try_files \$uri \$uri\/ \/index\.html;/);
});
