// Runtime regression for the self-hosted Coolify static image (KOMAA-1558).
//
// The config-text test in tests/coolify-healthz.test.mjs can pass while the
// shipped image still misbehaves (wrong include, wrong root, nginx drift).
// This script proves the contract over real HTTP against the built container:
//
//   node scripts/coolify-healthz-smoke.mjs http://127.0.0.1:18080
//
// It fails closed on any missing route, wrong content type, redirect drift or
// SPA-fallback regression, so the readiness probe cannot silently degrade to
// the HTML shell. Release provenance (ZARI-540) is likewise fail-closed: the
// exact /__release.json route must be no-store JSON or an explicit 404,
// never the SPA shell.
//
// ZARI-741: with AUTH_CALLBACK_UPSTREAM_PORT set, the script also runs a local
// fixture upstream for the Google OAuth callback proxy and checks the exact
// route, query pass-through, redirect/cookie pass-through, header stripping,
// non-callback fallback, safe failure when the upstream is gone, and that the
// OAuth code/state never reach the access log.

import http from "node:http";
import { readFileSync } from "node:fs";

const baseUrl = (process.argv[2] || process.env.COOLIFY_SMOKE_BASE_URL || "").replace(/\/+$/, "");
if (!baseUrl) {
  console.error("[coolify-smoke] usage: node scripts/coolify-healthz-smoke.mjs <base-url>");
  process.exit(2);
}

const READY_TIMEOUT_MS = 30_000;
const SPA_MARKER = '<div id="root"></div>';

// The callback proxy is tested against the exact upstream hostname the
// production config uses; the fixture answers on loopback instead.
const CALLBACK_UPSTREAM_PORT = Number(process.env.AUTH_CALLBACK_UPSTREAM_PORT || 0);
const CALLBACK_UPSTREAM_HOST = "supabase-staging.51.89.174.58.sslip.io";
const CALLBACK_CODE = "fixture-code";
const CALLBACK_STATE = "fixture-state";
const ACCESS_LOG = process.env.NGINX_ACCESS_LOG || "";

function get(path, init = {}) {
  return fetch(`${baseUrl}${path}`, {
    redirect: "manual",
    signal: AbortSignal.timeout(5_000),
    ...init,
  });
}

async function waitForSite() {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let lastError = "no response";
  while (Date.now() < deadline) {
    try {
      const res = await get("/");
      if (res.status === 200) return res;
      lastError = `GET / returned ${res.status}`;
    } catch (error) {
      lastError = error.message;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`site did not become ready within ${READY_TIMEOUT_MS}ms: ${lastError}`);
}

// Minimal GoTrue stand-in on loopback. It records what nginx forwarded and
// answers with the redirect/cookie shape the real callback contract needs.
function startCallbackFixture() {
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push({
      url: request.url ?? "",
      host: request.headers.host ?? null,
      forwardedHost: request.headers["x-forwarded-host"] ?? null,
      cookie: request.headers.cookie ?? null,
      authorization: request.headers.authorization ?? null,
    });
    response.writeHead(302, {
      location: `https://panel.zariszlif.pl/auth/?code=${CALLBACK_CODE}&state=${CALLBACK_STATE}`,
      "set-cookie": "sb-fixture=1; Path=/; HttpOnly; SameSite=Lax",
      "content-type": "text/html; charset=utf-8",
      "x-fixture-received-url": request.url ?? "",
      "x-fixture-host": request.headers.host ?? "",
      "x-fixture-forwarded-host": request.headers["x-forwarded-host"] ?? "",
      "x-fixture-cookie": request.headers.cookie ?? "",
      "x-fixture-authorization": request.headers.authorization ?? "",
    });
    response.end("redirect");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(CALLBACK_UPSTREAM_PORT, "127.0.0.1", () => resolve({ server, requests }));
  });
}

const stopServer = (server) =>
  new Promise((resolve) => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
  });

const failures = [];
function check(name, condition, detail) {
  if (condition) {
    console.log(`[coolify-smoke] PASS ${name}`);
  } else {
    failures.push(`${name} — ${detail}`);
    console.error(`[coolify-smoke] FAIL ${name} — ${detail}`);
  }
}

const contentType = (res) => res.headers.get("content-type") ?? "";
const isPlainText = (res) => /^text\/plain\b/i.test(contentType(res));
const isHtml = (res) => /^text\/html\b/i.test(contentType(res));

const isJavaScript = (res) => /^(?:text|application)\/(?:javascript|ecmascript)\b/i.test(contentType(res));

async function checkSpaFallback(name, path) {
  const res = await get(path);
  const body = await res.text();
  check(name, res.status === 200 && isHtml(res) && body.includes(SPA_MARKER) && !res.headers.get("location"), `${res.status} ${contentType(res)}`);
}

let callbackFixture = null;
try {
  if (CALLBACK_UPSTREAM_PORT) callbackFixture = await startCallbackFixture();

  const root = await waitForSite();
  const rootBody = await root.text();
  check("/ is a healthy HTML app shell", isHtml(root) && rootBody.includes(SPA_MARKER), `${root.status} ${contentType(root)}`);

  const healthz = await get("/healthz");
  const healthzBody = await healthz.text();
  check("/healthz is 200 text/plain", healthz.status === 200 && isPlainText(healthz), `${healthz.status} ${contentType(healthz)}`);
  check('/healthz body is the literal "ok\\n"', healthzBody === "ok\n", JSON.stringify(healthzBody));

  // Release provenance (ZARI-540): exact route only, no-store, fail-closed.
  // The build-stage artifact has no __release.json yet (the runtime entrypoint
  // writes it from SOURCE_COMMIT), so there a 404 is the correct fail-closed
  // answer. Set RELEASE_PROVENANCE_REQUIRED=1 (and optionally
  // EXPECTED_RELEASE_SHA) once the entrypoint-generated file exists.
  const provenanceRequired = process.env.RELEASE_PROVENANCE_REQUIRED === "1";
  const expectedReleaseSha = process.env.EXPECTED_RELEASE_SHA || "";
  const release = await get("/__release.json");
  const releaseBody = await release.text();
  const releaseCacheControl = release.headers.get("cache-control") ?? "";
  const isJson = /^application\/json\b/i.test(contentType(release));
  check(
    "/__release.json is never the SPA shell",
    // A fail-closed 404 legitimately carries nginx's small HTML error page;
    // the regression being guarded is returning the 200 SPA app shell.
    !releaseBody.includes(SPA_MARKER) && !(release.status === 200 && isHtml(release)),
    `${release.status} ${contentType(release)}`,
  );
  check(
    "/__release.json sends Cache-Control: no-store",
    /(?:^|,)\s*no-store\s*(?:,|$)/i.test(releaseCacheControl),
    `${release.status} cache-control=${JSON.stringify(releaseCacheControl)}`,
  );
  if (release.status === 200) {
    let releaseJson = null;
    try {
      releaseJson = JSON.parse(releaseBody);
    } catch {
      releaseJson = null;
    }
    check(
      "/__release.json is 200 application/json with the canonical schema",
      isJson &&
        releaseJson !== null &&
        /^[0-9a-f]{40}$/.test(releaseJson.commit ?? "") &&
        releaseJson.source === "jtrtdhrst/zar-i-szlif" &&
        (!expectedReleaseSha || releaseJson.commit === expectedReleaseSha),
      `${release.status} ${contentType(release)} ${releaseBody.slice(0, 120)}`,
    );
  } else {
    check(
      "/__release.json missing file fails closed with explicit 404",
      release.status === 404 && !provenanceRequired,
      `${release.status} provenanceRequired=${provenanceRequired}`,
    );
  }

  const releaseExtra = await get("/__release.json/extra");
  const releaseExtraBody = await releaseExtra.text();
  check(
    "/__release.json/extra does not match the exact provenance route",
    releaseExtra.status === 200 && isHtml(releaseExtra) && releaseExtraBody.includes(SPA_MARKER),
    `${releaseExtra.status} ${contentType(releaseExtra)}`,
  );

  const health = await get("/health");
  const healthBody = await health.text();
  check(
    "/health stays a distinct HTML SPA fallback",
    health.status === 200 && isHtml(health) && healthBody.includes(SPA_MARKER),
    `${health.status} ${contentType(health)}`,
  );

  const extra = await get("/healthz/extra");
  const extraBody = await extra.text();
  check(
    "/healthz/extra does not match the exact readiness route",
    extra.status === 200 && isHtml(extra) && extraBody.includes(SPA_MARKER),
    `${extra.status} ${contentType(extra)}`,
  );

  await checkSpaFallback("retired legacy /panel route serves the SPA", "/panel");
  await checkSpaFallback("retired legacy /panel/* route serves the SPA", "/panel/users");

  const page = await get("/integrations/google/callback/");
  const pageBody = await page.text();
  check("Google callback serves its HTML page", page.status === 200 && isHtml(page) && pageBody.includes('id="google-callback-status"') && !pageBody.includes(SPA_MARKER), `${page.status} ${contentType(page)}`);
  const core = await get("/integrations/google/callback/core.js");
  const coreBody = await core.text();
  check("Google callback serves its JavaScript module", core.status === 200 && isJavaScript(core) && coreBody.includes("export function parseGoogleCallback") && coreBody.includes("export async function completeGoogleCallback") && !coreBody.includes(SPA_MARKER), `${core.status} ${contentType(core)}`);

  // ZARI-741: exact Google OAuth callback proxy.
  if (callbackFixture) {
    const authPage = await get("/auth/");
    const authBody = await authPage.text();
    check(
      "/auth/ keeps serving the static sign-in page",
      authPage.status === 200 && isHtml(authPage) && authBody.includes('id="auth-root"') && !authBody.includes(SPA_MARKER),
      `${authPage.status} ${contentType(authPage)}`,
    );

    const callbackPath = `/auth/v1/callback?code=${CALLBACK_CODE}&state=${CALLBACK_STATE}`;
    const callback = await get(callbackPath, {
      headers: { cookie: "sb-panel=must-not-leak", authorization: "Bearer must-not-leak" },
    });
    const callbackBody = await callback.text();
    check(
      "/auth/v1/callback forwards the exact path and query",
      callback.headers.get("x-fixture-received-url") === `/auth/v1/callback?code=${CALLBACK_CODE}&state=${CALLBACK_STATE}`,
      `${callback.status} ${callback.headers.get("x-fixture-received-url")}`,
    );
    check(
      "/auth/v1/callback preserves GoTrue's redirect",
      callback.status === 302 &&
        callback.headers.get("location") === `https://panel.zariszlif.pl/auth/?code=${CALLBACK_CODE}&state=${CALLBACK_STATE}`,
      `${callback.status} ${callback.headers.get("location")}`,
    );
    check(
      "/auth/v1/callback preserves GoTrue's cookie",
      (callback.headers.get("set-cookie") ?? "").startsWith("sb-fixture=1;"),
      JSON.stringify(callback.headers.get("set-cookie")),
    );
    check(
      "/auth/v1/callback preserves the upstream body and content type",
      callbackBody === "redirect" && /^text\/html\b/i.test(contentType(callback)),
      `${JSON.stringify(callbackBody.slice(0, 40))} ${contentType(callback)}`,
    );
    check(
      "/auth/v1/callback presents the Supabase host upstream",
      callback.headers.get("x-fixture-host") === CALLBACK_UPSTREAM_HOST,
      JSON.stringify(callback.headers.get("x-fixture-host")),
    );
    check(
      "/auth/v1/callback does not forward the panel host as X-Forwarded-Host",
      callback.headers.get("x-fixture-forwarded-host") === "",
      JSON.stringify(callback.headers.get("x-fixture-forwarded-host")),
    );
    check(
      "/auth/v1/callback does not forward panel cookies or caller credentials",
      callback.headers.get("x-fixture-cookie") === "" && callback.headers.get("x-fixture-authorization") === "",
      `cookie=${JSON.stringify(callback.headers.get("x-fixture-cookie"))} authorization=${JSON.stringify(callback.headers.get("x-fixture-authorization"))}`,
    );

    const requestsBefore = callbackFixture.requests.length;
    const nearMiss = await get("/auth/v1/callback/extra");
    const nearMissBody = await nearMiss.text();
    check(
      "/auth/v1/callback/extra does not match the exact callback route",
      nearMiss.status === 200 && isHtml(nearMiss) && nearMissBody.includes(SPA_MARKER) && callbackFixture.requests.length === requestsBefore,
      `${nearMiss.status} ${contentType(nearMiss)} upstream=${callbackFixture.requests.length - requestsBefore}`,
    );

    const otherAuthPath = await get("/auth/v1/other");
    const otherAuthBody = await otherAuthPath.text();
    check(
      "/auth/v1/other does not match the exact callback route",
      otherAuthPath.status === 200 && isHtml(otherAuthPath) && otherAuthBody.includes(SPA_MARKER) && callbackFixture.requests.length === requestsBefore,
      `${otherAuthPath.status} ${contentType(otherAuthPath)} upstream=${callbackFixture.requests.length - requestsBefore}`,
    );

    await stopServer(callbackFixture.server);
    const unavailable = await get(callbackPath);
    const unavailableBody = await unavailable.text();
    check(
      "/auth/v1/callback fails safely when GoTrue is unreachable",
      unavailable.status === 502 && !unavailableBody.includes(SPA_MARKER),
      `${unavailable.status} ${contentType(unavailable)}`,
    );

    if (ACCESS_LOG) {
      const log = readFileSync(ACCESS_LOG, "utf8");
      check(
        "the callback code and state never reach the access log",
        !log.includes(CALLBACK_CODE) && !log.includes(CALLBACK_STATE),
        "access log contains the OAuth code or state",
      );
    }
  }
} catch (error) {
  failures.push(`smoke run aborted — ${error.message}`);
  console.error(`[coolify-smoke] FAIL ${error.message}`);
} finally {
  if (callbackFixture) await stopServer(callbackFixture.server);
}

if (failures.length > 0) {
  console.error(`[coolify-smoke] FAIL (${failures.length} violation(s))`);
  process.exit(1);
}

console.log("[coolify-smoke] PASS");
