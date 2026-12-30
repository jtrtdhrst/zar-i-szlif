import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { mountConsent } from "../public/oauth/consent/consent.js";
import {
  consentRequestUrl,
  describeScope,
  parseAuthorizationId,
  parseConsentCallback,
  safeOAuthTarget,
  safeRedirectTarget,
  scopeList,
} from "../public/oauth/consent/consent-core.js";
import { PRODUCT_SUPABASE_ORIGIN, PRODUCT_SUPABASE_PROJECT_REF, SUPABASE_SESSION_KEY } from "../public/auth/session.js";

const NOW = 1_800_000_000_000;
const NOW_SECONDS = NOW / 1000;
const AUTHORIZATION_ID = "AbCdEf0123456789AbCdEf0123456789";
const PAGE_URL = `https://panel.example.test/oauth/consent/?authorization_id=${AUTHORIZATION_ID}`;
const SUPABASE_URL = PRODUCT_SUPABASE_ORIGIN;
const ANON_KEY = "sb_publishable_fixture";
// Supabase's native session shape: expires_at is seconds, never milliseconds.
const SESSION = {
  access_token: "access-token-1",
  refresh_token: "refresh-token-1",
  expires_at: NOW_SECONDS + 3600,
  expires_in: 3600,
  token_type: "bearer",
  user: { id: "user-1", email: "user@example.test" },
};
const DETAILS = {
  authorization_id: AUTHORIZATION_ID,
  redirect_uri: "https://client.example.test/callback",
  client: { id: "client-1", name: "Asystent AI", uri: "https://client.example.test" },
  user: { id: "user-1", email: "user@example.test" },
  scope: "openid email",
};
const APPROVED_REDIRECT = "https://client.example.test/callback?code=code-1&state=state-1";

const ELEMENT_IDS = [
  "consent-root",
  "consent-status",
  "consent-details",
  "consent-client-name",
  "consent-client-uri",
  "consent-user-email",
  "consent-scopes",
  "consent-redirect",
  "signin-form",
  "google-signin",
  "signin-email",
  "signin-password",
  "signin-submit",
  "signin-error",
  "decision-form",
  "consent-approve",
  "consent-deny",
  "consent-error",
];

function makeElement() {
  const listeners = new Map();
  return {
    textContent: "",
    value: "",
    hidden: false,
    disabled: false,
    dataset: {},
    addEventListener(type, listener) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
    async dispatch(type, event = {}) {
      const state = { defaultPrevented: false, ...event };
      state.preventDefault = () => {
        state.defaultPrevented = true;
      };
      for (const listener of listeners.get(type) ?? []) {
        await listener(state);
      }
      return state;
    },
  };
}

function makeDocument() {
  const elements = new Map(ELEMENT_IDS.map((id) => [id, makeElement()]));
  // Mirror the initial `hidden` attributes of oauth/consent/index.html.
  for (const id of ["consent-details", "signin-form", "decision-form"]) elements.get(id).hidden = true;
  return {
    elements,
    getElementById(id) {
      return elements.get(id) ?? null;
    },
  };
}

function makeStorage(seed = {}) {
  const entries = new Map(Object.entries(seed));
  return {
    entries,
    getItem(key) {
      return entries.get(key) ?? null;
    },
    setItem(key, value) {
      entries.set(key, String(value));
    },
    removeItem(key) {
      entries.delete(key);
    },
  };
}

function makeFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const route = routes.find((entry) => String(url).includes(entry.match));
    if (!route) throw new Error(`Unexpected fetch: ${url}`);
    const spec = typeof route.response === "function" ? route.response(init) : route.response;
    return new Response(JSON.stringify(spec.body ?? null), {
      status: spec.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

const configRoute = (config = { supabaseUrl: SUPABASE_URL, supabaseAnonKey: ANON_KEY }) => ({
  match: "config.json",
  response: { body: config },
});
const detailsRoute = (spec = { body: DETAILS }) => ({ match: "/oauth/authorizations/", response: spec });
const consentRoute = (spec = { body: { redirect_url: APPROVED_REDIRECT } }) => ({ match: "/consent", response: spec });
const tokenRoute = (
  spec = {
    body: {
      access_token: "access-token-2",
      refresh_token: "refresh-token-2",
      expires_in: 3600,
      token_type: "bearer",
      user: { id: "user-1", email: "user@example.test" },
    },
  },
) => ({ match: "/token?grant_type=", response: spec });

function makeHistory() {
  const replaced = [];
  return {
    replaced,
    replaceState(state, title, url) {
      replaced.push(String(url));
    },
  };
}

async function runConsent({
  routes,
  pageUrl = PAGE_URL,
  storage = makeStorage({ [SUPABASE_SESSION_KEY]: JSON.stringify(SESSION) }),
  createClient: createClientImpl = createClient,
  history = makeHistory(),
  now = () => NOW,
}) {
  const document = makeDocument();
  const navigations = [];
  const fetchImpl = makeFetch(routes);
  await mountConsent({
    document,
    pageUrl: new URL(pageUrl),
    fetchImpl,
    storage,
    navigate: (href) => navigations.push(href),
    createClient: createClientImpl,
    history,
    now,
  });
  return { document, elements: document.elements, navigations, fetchImpl, storage, history };
}

test("approving a valid request uses the SDK, keeps the shared session format and redirects", async () => {
  const { elements, navigations, fetchImpl } = await runConsent({
    routes: [configRoute(), consentRoute(), detailsRoute()],
  });
  assert.equal(SUPABASE_SESSION_KEY, "sb-r2gnunvpkqwmuew1tupbf7lx-auth-token");
  assert.equal(PRODUCT_SUPABASE_PROJECT_REF, "r2gnunvpkqwmuew1tupbf7lx");
  assert.equal(elements.get("consent-client-name").textContent, "Asystent AI");
  assert.equal(elements.get("consent-user-email").textContent, "user@example.test");
  assert.equal(elements.get("consent-scopes").textContent, "openid · Identyfikacja konta · email · Adres e-mail");
  assert.equal(elements.get("consent-details").hidden, false);
  assert.equal(elements.get("signin-form").hidden, true);
  assert.equal(elements.get("decision-form").hidden, false);
  // A seconds-based expiry is in the future; a milliseconds reader would have refreshed.
  assert.equal(fetchImpl.calls.some((call) => call.url.includes("grant_type=refresh_token")), false);

  await elements.get("consent-approve").dispatch("click");

  const detailsCall = fetchImpl.calls.find((call) => call.url.endsWith(`/oauth/authorizations/${AUTHORIZATION_ID}`));
  assert.equal(detailsCall.init.headers.Authorization, "Bearer access-token-1");
  assert.equal(detailsCall.init.headers.apikey, ANON_KEY);
  const consentCall = fetchImpl.calls.find((call) => call.url.endsWith(`/oauth/authorizations/${AUTHORIZATION_ID}/consent`));
  assert.ok(consentCall);
  assert.equal(consentCall.init.method, "POST");
  assert.deepEqual(JSON.parse(consentCall.init.body), { action: "approve" });
  assert.deepEqual(navigations, [APPROVED_REDIRECT]);
});

test("denying a request posts deny and follows the server redirect", async () => {
  const deniedRedirect = "https://client.example.test/callback?error=access_denied&state=state-1";
  const { elements, navigations, fetchImpl } = await runConsent({
    routes: [configRoute(), consentRoute({ body: { redirect_url: deniedRedirect } }), detailsRoute()],
  });
  await elements.get("consent-deny").dispatch("click");
  const consentCall = fetchImpl.calls.find((call) => call.url.endsWith("/consent"));
  assert.deepEqual(JSON.parse(consentCall.init.body), { action: "deny" });
  assert.deepEqual(navigations, [deniedRedirect]);
});

test("a link without a valid authorization_id stops before any network call", async () => {
  const { elements, fetchImpl } = await runConsent({
    routes: [],
    pageUrl: "https://panel.example.test/oauth/consent/?authorization_id=bad id",
  });
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(elements.get("consent-root").dataset.state, "error");
  assert.match(elements.get("consent-status").textContent, /nie zawiera prawidłowego żądania/);
  assert.equal(elements.get("signin-form").hidden, true);
});

test("a terminal state keeps every form hidden and can never natively submit", async () => {
  const { elements, navigations } = await runConsent({
    routes: [],
    pageUrl: "https://panel.example.test/oauth/consent/?authorization_id=bad id",
  });
  assert.equal(elements.get("consent-details").hidden, true);
  assert.equal(elements.get("signin-form").hidden, true);
  assert.equal(elements.get("decision-form").hidden, true);
  elements.get("signin-email").value = "qa-dummy@example.invalid";
  elements.get("signin-password").value = "dummy-not-a-secret";
  const event = await elements.get("signin-form").dispatch("submit");
  assert.equal(event.defaultPrevented, true);
  assert.deepEqual(navigations, []);
});

test("the stylesheet makes hidden win over every layout rule", async () => {
  // The unit environment has no browser; `[hidden]` with !important is the
  // exact guarantee that no layout rule can render a terminal-state form.
  const css = await readFile(new URL("../public/oauth/consent/consent.css", import.meta.url), "utf8");
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/);
});

test("configuration fails closed for a non-HTTPS origin, a missing key or a service-role key", async (t) => {
  const serviceRoleJwt = [
    Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"),
    Buffer.from(JSON.stringify({ role: "service_role" })).toString("base64url"),
    "signature",
  ].join(".");
  const cases = {
    "http origin": { supabaseUrl: "http://supabase.example.test", supabaseAnonKey: ANON_KEY },
    "unexpected https origin": { supabaseUrl: "https://supabase.example.test", supabaseAnonKey: ANON_KEY },
    "missing key": { supabaseUrl: SUPABASE_URL, supabaseAnonKey: "" },
    "malformed key": { supabaseUrl: SUPABASE_URL, supabaseAnonKey: "arbitrary-string" },
    "service-role key": { supabaseUrl: SUPABASE_URL, supabaseAnonKey: serviceRoleJwt },
    "secret key": { supabaseUrl: SUPABASE_URL, supabaseAnonKey: "sb_secret_123" },
  };
  for (const [name, config] of Object.entries(cases)) {
    await t.test(name, async () => {
      const { elements, fetchImpl } = await runConsent({
        routes: [configRoute(config)],
        storage: makeStorage(),
      });
      assert.equal(fetchImpl.calls.length, 1);
      assert.equal(elements.get("consent-root").dataset.state, "error");
      assert.match(elements.get("consent-status").textContent, /nie jest skonfigurowana/);
    });
  }
});

test("an unavailable session is cleared, never rendered, and asks for sign-in", async () => {
  const { elements, storage } = await runConsent({
    routes: [
      configRoute(),
      detailsRoute({ status: 401, body: { message: "token access-token-1 invalid" } }),
    ],
  });
  assert.equal(elements.get("signin-form").hidden, false);
  assert.equal(elements.get("google-signin").hidden, false);
  assert.equal(elements.get("decision-form").hidden, true);
  assert.equal(storage.getItem(SUPABASE_SESSION_KEY), null);
  const rendered = [...elements.values()].map((element) => element.textContent).join("\n");
  assert.doesNotMatch(rendered, /access-token-1/);
  assert.match(elements.get("consent-status").textContent, /Sesja wygasła/);
});

test("another project's Supabase session is never read", async () => {
  const { elements } = await runConsent({
    routes: [configRoute()],
    storage: makeStorage({
      "sb-other-project-auth-token": JSON.stringify({ ...SESSION, access_token: "other-project-token" }),
    }),
  });
  assert.equal(elements.get("signin-form").hidden, false);
  assert.equal(elements.get("consent-details").hidden, true);
});

test("an unsafe redirect target is never followed", async (t) => {
  const cases = {
    javascript: "javascript:alert(1)",
    "foreign origin": "https://evil.example.test/callback?code=code-1",
    "wrong path": "https://client.example.test/other?code=code-1",
  };
  for (const [name, redirect] of Object.entries(cases)) {
    await t.test(name, async () => {
      const { elements, navigations } = await runConsent({
        routes: [configRoute(), consentRoute({ body: { redirect_url: redirect } }), detailsRoute()],
      });
      await elements.get("consent-approve").dispatch("click");
      assert.deepEqual(navigations, []);
      assert.equal(elements.get("consent-root").dataset.state, "error");
      assert.match(elements.get("consent-status").textContent, /nie można bezpiecznie przekierować/i);
    });
  }
});

test("signing in through the SDK stores a seconds-based session, clears the password and loads the request", async () => {
  const { elements, fetchImpl, storage } = await runConsent({
    routes: [configRoute(), tokenRoute(), detailsRoute()],
    storage: makeStorage(),
  });
  assert.equal(elements.get("signin-form").hidden, false);
  elements.get("signin-email").value = "user@example.test";
  elements.get("signin-password").value = "correct horse battery staple";

  await elements.get("signin-form").dispatch("submit");

  const tokenCall = fetchImpl.calls.find((call) => call.url.includes("/token?grant_type=password"));
  assert.ok(tokenCall);
  assert.deepEqual(JSON.parse(tokenCall.init.body), {
    email: "user@example.test",
    password: "correct horse battery staple",
    gotrue_meta_security: {},
  });
  assert.equal(elements.get("signin-password").value, "");
  assert.equal(elements.get("consent-details").hidden, false);
  assert.equal(elements.get("signin-form").hidden, true);
  const stored = JSON.parse(storage.getItem(SUPABASE_SESSION_KEY));
  assert.equal(stored.access_token, "access-token-2");
  assert.equal(stored.expires_in, 3600);
  assert.ok(stored.expires_at < 1e11, `expires_at must be seconds, got ${stored.expires_at}`);
  assert.ok(Math.abs(stored.expires_at - (Math.floor(Date.now() / 1000) + 3600)) <= 10);
});

test("a failed sign-in shows one generic message and keeps the request hidden", async () => {
  const { elements } = await runConsent({
    routes: [configRoute(), tokenRoute({ status: 400, body: { error_code: "invalid_credentials" } })],
    storage: makeStorage(),
  });
  elements.get("signin-email").value = "user@example.test";
  elements.get("signin-password").value = "wrong";
  await elements.get("signin-form").dispatch("submit");
  assert.match(elements.get("signin-error").textContent, /Nie udało się zalogować/);
  assert.equal(elements.get("decision-form").hidden, true);
});

// ZARI-722 pins the shared Product Auth client to the PKCE flow. Until that PR
// merges, this shim applies the same option so the consent page is tested
// against the merged contract, not today's implicit default.
const pkceCreateClient = (url, key, options) =>
  createClient(url, key, { ...options, auth: { ...options.auth, flowType: "pkce" } });

test("Google sign-in starts a PKCE authorize URL that returns to the same consent request", async () => {
  const { elements, navigations, storage } = await runConsent({
    routes: [configRoute()],
    storage: makeStorage(),
    createClient: pkceCreateClient,
  });
  assert.equal(elements.get("signin-form").hidden, false);
  await elements.get("google-signin").dispatch("click");

  assert.equal(navigations.length, 1);
  const target = new URL(navigations[0]);
  assert.equal(target.origin, PRODUCT_SUPABASE_ORIGIN);
  assert.equal(target.pathname, "/auth/v1/authorize");
  assert.equal(target.searchParams.get("provider"), "google");
  assert.equal(target.searchParams.get("redirect_to"), PAGE_URL);
  assert.ok(target.searchParams.get("code_challenge"));
  assert.equal(target.searchParams.get("code_challenge_method"), "s256");
  assert.doesNotMatch(navigations[0], /access_token|refresh_token|token=/);
  // The verifier lives in the shared Product session storage, never the URL.
  assert.ok([...storage.entries.keys()].some((key) => key.endsWith("-code-verifier")));
});

test("Google sign-in never follows a non-PKCE, foreign or malformed authorize URL", async (t) => {
  const authorize = `${PRODUCT_SUPABASE_ORIGIN}/auth/v1/authorize`;
  const cases = {
    "implicit flow without a PKCE challenge": `${authorize}?provider=google&redirect_to=${encodeURIComponent(PAGE_URL)}`,
    "foreign origin": "https://evil.example.test/auth/v1/authorize?provider=google&code_challenge=x&code_challenge_method=s256",
    "wrong provider": `${authorize}?provider=github&code_challenge=x&code_challenge_method=s256`,
    javascript: "javascript:alert(1)",
  };
  for (const [name, url] of Object.entries(cases)) {
    await t.test(name, async () => {
      const { elements, navigations } = await runConsent({
        routes: [configRoute()],
        storage: makeStorage(),
        createClient: () => ({ auth: { signInWithOAuth: async () => ({ data: { url }, error: null }) } }),
      });
      await elements.get("google-signin").dispatch("click");
      assert.deepEqual(navigations, []);
      assert.match(elements.get("signin-error").textContent, /Google/);
      assert.equal(elements.get("consent-root").dataset.state, "signin");
    });
  }
});

const CALLBACK_CODE = "abcdef1234567890";
const CALLBACK_URL = `${PAGE_URL}&code=${CALLBACK_CODE}`;
const VERIFIER_KEY = `${SUPABASE_SESSION_KEY}-code-verifier`;

test("a Google callback exchanges the code once and resumes the same consent request", async () => {
  const { elements, navigations, fetchImpl, history, storage } = await runConsent({
    pageUrl: CALLBACK_URL,
    // The SDK stores the PKCE verifier as JSON, like every other auth value.
    storage: makeStorage({ [VERIFIER_KEY]: JSON.stringify("verifier-1") }),
    routes: [configRoute(), tokenRoute(), detailsRoute()],
    now: () => Date.now(),
  });

  const tokenCall = fetchImpl.calls.find((call) => call.url.includes("/token?grant_type=pkce"));
  assert.ok(tokenCall);
  assert.deepEqual(JSON.parse(tokenCall.init.body), {
    auth_code: CALLBACK_CODE,
    code_verifier: "verifier-1",
  });
  const detailsCall = fetchImpl.calls.find((call) => call.url.endsWith(`/oauth/authorizations/${AUTHORIZATION_ID}`));
  assert.equal(detailsCall.init.headers.Authorization, "Bearer access-token-2");
  assert.equal(elements.get("decision-form").hidden, false);
  assert.equal(elements.get("consent-root").dataset.state, "ready");
  assert.deepEqual(navigations, []);
  // The callback parameters are gone, the pending request is not.
  assert.deepEqual(history.replaced, [PAGE_URL]);
  assert.equal(storage.getItem(VERIFIER_KEY), null);
  const rendered = [...elements.values()].map((element) => element.textContent).join("\n");
  assert.doesNotMatch(rendered, new RegExp(CALLBACK_CODE));
});

test("a denied Google callback keeps the request and offers sign-in again", async () => {
  const { elements, navigations, fetchImpl, history } = await runConsent({
    pageUrl: `${PAGE_URL}&error=access_denied&error_description=User+denied`,
    storage: makeStorage(),
    routes: [configRoute()],
  });
  assert.equal(fetchImpl.calls.filter((call) => call.url.includes("/token")).length, 0);
  assert.equal(elements.get("signin-form").hidden, false);
  assert.equal(elements.get("decision-form").hidden, true);
  assert.match(elements.get("consent-status").textContent, /anulowane/);
  assert.deepEqual(history.replaced, [PAGE_URL]);
  assert.deepEqual(navigations, []);
});

test("a malformed Google callback is rejected before any exchange", async () => {
  const { elements, fetchImpl, history } = await runConsent({
    pageUrl: `${PAGE_URL}&code=bad code`,
    storage: makeStorage(),
    routes: [configRoute()],
  });
  assert.equal(fetchImpl.calls.filter((call) => call.url.includes("/token")).length, 0);
  assert.match(elements.get("consent-status").textContent, /Nieprawidłowy link logowania/);
  assert.deepEqual(history.replaced, [PAGE_URL]);
});

test("a spent code on refresh falls back to the stored session and keeps the request", async () => {
  const { elements, fetchImpl, history } = await runConsent({
    pageUrl: CALLBACK_URL,
    storage: makeStorage({
      [SUPABASE_SESSION_KEY]: JSON.stringify(SESSION),
      [VERIFIER_KEY]: JSON.stringify("verifier-spent"),
    }),
    routes: [configRoute(), tokenRoute({ status: 400, body: { error_code: "invalid_grant" } }), detailsRoute()],
  });
  assert.ok(fetchImpl.calls.some((call) => call.url.includes("/token?grant_type=pkce")));
  const detailsCall = fetchImpl.calls.find((call) => call.url.endsWith(`/oauth/authorizations/${AUTHORIZATION_ID}`));
  assert.equal(detailsCall.init.headers.Authorization, "Bearer access-token-1");
  assert.equal(elements.get("decision-form").hidden, false);
  assert.deepEqual(history.replaced, [PAGE_URL]);
});

test("an auto-approved consent follows only the validated server redirect", async () => {
  const { elements, navigations } = await runConsent({
    routes: [configRoute(), detailsRoute({ body: { redirect_url: APPROVED_REDIRECT } })],
  });
  assert.deepEqual(navigations, [APPROVED_REDIRECT]);
  assert.equal(elements.get("decision-form").hidden, true);
});

test("the vendored browser bundle is the pinned installed SDK", async () => {
  const require = createRequire(import.meta.url);
  const packageJsonPath = require.resolve("@supabase/supabase-js/package.json");
  const packageRoot = dirname(packageJsonPath);
  const { version } = JSON.parse(await readFile(packageJsonPath, "utf8"));
  const installed = await readFile(join(packageRoot, "dist/umd/supabase.js"));
  const vendored = await readFile(new URL("../public/auth/vendor/supabase-js-2.120.1.js", import.meta.url));
  assert.deepEqual(vendored, installed);
  const appPackage = JSON.parse(await readFile(new URL("../../panel/package.json", import.meta.url), "utf8"));
  assert.equal(appPackage.devDependencies["@supabase/supabase-js"], version);
});

test("shipped consent assets stay inert and same-origin", async () => {
  const html = await readFile(new URL("../public/oauth/consent/index.html", import.meta.url), "utf8");
  assert.equal((html.match(/<script/g) ?? []).length, 2);
  assert.match(html, /<script src="\/auth\/vendor\/supabase-js-2\.120\.1\.js"><\/script>/);
  assert.match(html, /<script type="module" src="\.\/consent\.js"><\/script>/);
  assert.doesNotMatch(html, /https?:\/\//i);
  // The Google option lives inside the sign-in form and can never submit it.
  assert.match(html, /<form id="signin-form"[^>]*>[\s\S]*<button id="google-signin"[^>]*type="button"/);
  assert.match(html, /id="signin-password"/);
  const config = JSON.parse(await readFile(new URL("../public/oauth/consent/config.json", import.meta.url), "utf8"));
  assert.deepEqual(config, { supabaseUrl: "", supabaseAnonKey: "" });
});

test("core parsing and redirect rules", () => {
  assert.equal(parseAuthorizationId(AUTHORIZATION_ID), AUTHORIZATION_ID);
  assert.equal(parseAuthorizationId("short"), "short");
  assert.equal(parseAuthorizationId("has space"), null);
  assert.equal(parseAuthorizationId(""), null);
  assert.deepEqual(scopeList("openid  email openid"), ["openid", "email"]);
  assert.equal(describeScope("email"), "email · Adres e-mail");
  assert.equal(describeScope("custom"), "custom");
  assert.equal(safeRedirectTarget(APPROVED_REDIRECT, "https://client.example.test/callback"), APPROVED_REDIRECT);
  assert.equal(safeRedirectTarget("javascript:alert(1)", null), null);
  assert.equal(safeRedirectTarget("data:text/html,hi", null), null);
  assert.equal(safeRedirectTarget("http://client.example.test/callback", null), null);
  assert.equal(safeRedirectTarget("https://client.example.test/callback", "https://other.example.test/callback"), null);
  assert.equal(safeRedirectTarget("https://client.example.test/other", "https://client.example.test/callback"), null);
});

test("callback, consent URL and authorize URL rules", () => {
  assert.equal(parseConsentCallback(PAGE_URL), null);
  assert.deepEqual(parseConsentCallback(`${PAGE_URL}&code=${CALLBACK_CODE}`), { kind: "code", code: CALLBACK_CODE });
  assert.deepEqual(parseConsentCallback(`${PAGE_URL}&error=access_denied`), { kind: "error", error: "access_denied" });
  assert.deepEqual(parseConsentCallback(`${PAGE_URL}&code=bad code`), { kind: "invalid" });
  assert.equal(parseConsentCallback("not a url"), null);

  assert.equal(consentRequestUrl(`${PAGE_URL}&code=${CALLBACK_CODE}&error=x#frag`), PAGE_URL);
  assert.equal(consentRequestUrl("https://panel.example.test/oauth/consent/?code=abcdef123"), "https://panel.example.test/oauth/consent/");

  const authorize = `${PRODUCT_SUPABASE_ORIGIN}/auth/v1/authorize?provider=google&code_challenge=x`;
  assert.equal(safeOAuthTarget(authorize, PRODUCT_SUPABASE_ORIGIN), authorize);
  assert.equal(safeOAuthTarget("javascript:alert(1)", PRODUCT_SUPABASE_ORIGIN), null);
  assert.equal(safeOAuthTarget(`https://evil.example.test/auth/v1/authorize?provider=google&code_challenge=x`, PRODUCT_SUPABASE_ORIGIN), null);
  assert.equal(safeOAuthTarget(`${PRODUCT_SUPABASE_ORIGIN}/auth/v1/authorize?provider=google`, PRODUCT_SUPABASE_ORIGIN), null);
  assert.equal(safeOAuthTarget(authorize, null), null);
});
