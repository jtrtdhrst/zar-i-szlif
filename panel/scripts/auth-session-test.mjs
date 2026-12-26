// SDK-backed tests for the Product Web sign-in page and shared session
// adapter. The vendored official Supabase UMD build is evaluated in an
// isolated vm sandbox; storage and fetch are in-memory fakes, so no network
// or browser is needed.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

import {
  PRODUCT_SUPABASE_ORIGIN,
  PRODUCT_SUPABASE_PROJECT_REF,
  SUPABASE_SESSION_KEY,
  clearProductSession,
  createProductAuthClient,
  ensureProductSession,
  isProductProjectToken,
  isSecretKey,
  parseAuthConfig,
  parsePublishableKey,
  parseStoredSession,
  parseSupabaseOrigin,
  parseOAuthCallback,
  readProductSession,
  signOutProduct,
} from "../public/auth/session.js";
import { AUTH_MESSAGES, authErrorMessage, mountAuthPage } from "../public/auth/page.js";

const sdkSource = await readFile(
  new URL("../public/auth/vendor/supabase-js-2.120.1.js", import.meta.url),
  "utf8",
);

function loadSdk() {
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    URL,
    URLSearchParams,
    Headers,
    Request,
    Response,
    TextEncoder,
    TextDecoder,
    AbortController,
    structuredClone,
    Blob,
    FormData,
    btoa,
    atob,
    crypto: globalThis.crypto,
  };
  if (typeof WebSocket !== "undefined") sandbox.WebSocket = WebSocket;
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(sdkSource, sandbox, { filename: "supabase-js-2.120.1.js" });
  return sandbox.supabase;
}

const sdk = loadSdk();
const SUPABASE_URL = PRODUCT_SUPABASE_ORIGIN;
// Anchor to the real clock: the SDK computes refreshed expires_at itself.
const NOW_MS = Date.now();
const NOW_S = Math.floor(NOW_MS / 1000);

function jwt(payload) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode(payload)}.test-signature`;
}

const ACCESS_TOKEN = jwt({
  sub: "user-1",
  email: "user@example.test",
  ref: PRODUCT_SUPABASE_PROJECT_REF,
  role: "authenticated",
  exp: NOW_S + 3600,
});
const FOREIGN_TOKEN = jwt({
  sub: "user-2",
  email: "other@example.test",
  ref: "another-project-ref",
  role: "authenticated",
  exp: NOW_S + 3600,
});
const ANON_KEY = jwt({ iss: "supabase", ref: PRODUCT_SUPABASE_PROJECT_REF, role: "anon" });
const SECRET_KEY = jwt({ iss: "supabase", ref: PRODUCT_SUPABASE_PROJECT_REF, role: "service_role" });

function sessionJson(overrides = {}) {
  return JSON.stringify({
    access_token: ACCESS_TOKEN,
    refresh_token: "refresh-1",
    expires_in: 3600,
    token_type: "bearer",
    user: { id: "user-1", email: "user@example.test" },
    expires_at: NOW_S + 3600,
    ...overrides,
  });
}

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
    key: (index) => [...data.keys()][index] ?? null,
    get length() {
      return data.size;
    },
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function apiError({ error = "invalid_grant", description = "Invalid login credentials", code }, status = 400) {
  return jsonResponse(
    { error, error_description: description, error_code: code, msg: description },
    status,
  );
}

function fakeFetch(handler) {
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const url = String(input?.url ?? input);
    const method = String(init.method ?? input?.method ?? "GET").toUpperCase();
    const body = init.body ? String(init.body) : "";
    calls.push({ url, method, body });
    const result = handler({ url, method, body });
    if (result instanceof Error) throw result;
    return result;
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

function authHandler(options = {}) {
  const {
    config = { supabaseUrl: SUPABASE_URL, supabaseAnonKey: ANON_KEY },
    failSignIn = null,
    failRefresh = null,
    failSignOut = null,
    failExchange = null,
  } = options;
  return ({ url, method, body }) => {
    if (url.endsWith("/auth/config.json")) return jsonResponse(config);
    if (url.includes("/auth/v1/token") && url.includes("grant_type=password")) {
      if (failSignIn) return failSignIn;
      return jsonResponse({
        access_token: ACCESS_TOKEN,
        refresh_token: "refresh-2",
        expires_in: 3600,
        token_type: "bearer",
        user: { id: "user-1", email: "user@example.test" },
      });
    }
    if (url.includes("/auth/v1/token") && url.includes("grant_type=refresh_token")) {
      if (failRefresh) return failRefresh;
      return jsonResponse({
        access_token: ACCESS_TOKEN,
        refresh_token: "refresh-3",
        expires_in: 3600,
        token_type: "bearer",
        user: { id: "user-1", email: "user@example.test" },
      });
    }
    if (url.includes("/auth/v1/token") && url.includes("grant_type=pkce")) {
      // The SDK posts the stored PKCE verifier; without it Supabase rejects.
      const parsed = JSON.parse(body || "{}");
      if (!parsed.code_verifier) {
        return apiError({ error: "invalid_grant", description: "code verifier not found", code: "pkce_verifier_missing" });
      }
      if (failExchange) return failExchange;
      return jsonResponse({
        access_token: ACCESS_TOKEN,
        refresh_token: "refresh-2",
        expires_in: 3600,
        token_type: "bearer",
        user: { id: "user-1", email: "user@example.test" },
      });
    }
    if (url.includes("/auth/v1/logout")) {
      if (failSignOut) return failSignOut;
      return new Response(null, { status: 204 });
    }
    if (url.includes("/auth/v1/user")) {
      return jsonResponse({ id: "user-1", email: "user@example.test" });
    }
    return jsonResponse({ msg: `Unexpected route: ${method} ${url}` }, 500);
  };
}

function makeClient({ storage = memoryStorage(), fetchImpl = fakeFetch(authHandler()) } = {}) {
  const client = createProductAuthClient({
    sdk,
    config: { supabaseUrl: SUPABASE_URL, supabaseAnonKey: ANON_KEY },
    storage,
    fetchImpl,
  });
  return { client, storage, fetchImpl };
}

// ---- configuration and stored session parsing -------------------------------

test("supabase origin accepts the reviewed Product origin and loopback HTTP only", () => {
  // Pinned: widening the allowed origin must be an explicit, reviewed change.
  assert.equal(PRODUCT_SUPABASE_ORIGIN, "https://supabase-staging.51.89.174.58.sslip.io");
  assert.equal(parseSupabaseOrigin(PRODUCT_SUPABASE_ORIGIN), PRODUCT_SUPABASE_ORIGIN);
  assert.equal(parseSupabaseOrigin(`${PRODUCT_SUPABASE_ORIGIN}.evil.test`), null);
  assert.equal(parseSupabaseOrigin(` ${PRODUCT_SUPABASE_ORIGIN}/auth/v1 `), PRODUCT_SUPABASE_ORIGIN);
  assert.equal(parseSupabaseOrigin("http://localhost:54321"), "http://localhost:54321");
  assert.equal(parseSupabaseOrigin("http://127.0.0.1:54321"), "http://127.0.0.1:54321");
  assert.equal(parseSupabaseOrigin("https://panel.zariszlif.pl"), null);
  assert.equal(parseSupabaseOrigin("https://other.supabase.test"), null);
  assert.equal(parseSupabaseOrigin("http://panel.zariszlif.pl"), null);
  assert.equal(parseSupabaseOrigin("https://user:pass@example.test"), null);
  assert.equal(parseSupabaseOrigin("javascript:alert(1)"), null);
  assert.equal(parseSupabaseOrigin(""), null);
  assert.equal(parseSupabaseOrigin(null), null);
});

test("secret keys are rejected and publishable keys accepted", () => {
  assert.equal(isSecretKey("sb_secret_abc"), true);
  assert.equal(isSecretKey("  sb_secret_abc  "), true);
  assert.equal(isSecretKey(SECRET_KEY), true);
  assert.equal(isSecretKey(` ${SECRET_KEY} `), true);
  assert.equal(isSecretKey(ANON_KEY), false);
  assert.equal(parsePublishableKey("sb_publishable_abc"), "sb_publishable_abc");
  assert.equal(parsePublishableKey(" sb_publishable_abc "), "sb_publishable_abc");
  assert.equal(parsePublishableKey(ANON_KEY), ANON_KEY);
  assert.equal(parsePublishableKey("sb_secret_abc"), null);
  assert.equal(parsePublishableKey("  sb_secret_abc  "), null);
  assert.equal(parsePublishableKey(` ${SECRET_KEY} `), null);
  assert.equal(parsePublishableKey("sb_publishable_"), null);
  assert.equal(parsePublishableKey("sb_publishable_bad key"), null);
  assert.equal(parsePublishableKey("arbitrary-string"), null);
  assert.equal(parsePublishableKey(jwt({ role: "authenticated" })), null);
  assert.equal(parsePublishableKey(jwt({ role: "anon", ref: "another-project-ref" })), null);
  assert.equal(parsePublishableKey(""), null);
});

test("auth config fails closed on missing, unsafe or secret values", () => {
  assert.deepEqual(parseAuthConfig({ supabaseUrl: SUPABASE_URL, supabaseAnonKey: ANON_KEY }), {
    supabaseUrl: SUPABASE_URL,
    supabaseAnonKey: ANON_KEY,
  });
  assert.equal(parseAuthConfig({ supabaseUrl: "", supabaseAnonKey: "" }), null);
  assert.equal(parseAuthConfig({ supabaseUrl: SUPABASE_URL }), null);
  assert.equal(parseAuthConfig({ supabaseUrl: "http://evil.test", supabaseAnonKey: ANON_KEY }), null);
  assert.equal(parseAuthConfig({ supabaseUrl: "https://evil.test", supabaseAnonKey: ANON_KEY }), null);
  assert.equal(parseAuthConfig({ supabaseUrl: SUPABASE_URL, supabaseAnonKey: "arbitrary-string" }), null);
  assert.equal(parseAuthConfig({ supabaseUrl: SUPABASE_URL, supabaseAnonKey: SECRET_KEY }), null);
  assert.equal(parseAuthConfig(null), null);
});

test("stored session keeps the SDK's seconds-based expires_at", () => {
  const parsed = parseStoredSession(sessionJson());
  assert.equal(parsed.expiresAt, NOW_S + 3600);
  assert.equal(parsed.userId, "user-1");
  assert.equal(parsed.email, "user@example.test");
  assert.equal(parseStoredSession(JSON.stringify({ currentSession: JSON.parse(sessionJson()) })).expiresAt, NOW_S + 3600);
  const legacy = parseStoredSession(JSON.stringify([ACCESS_TOKEN, "refresh-1", NOW_S + 60, { id: "user-1" }]));
  assert.equal(legacy.expiresAt, NOW_S + 60);
  assert.equal(parseStoredSession("not json"), null);
  assert.equal(parseStoredSession(JSON.stringify({ access_token: ACCESS_TOKEN })), null);
  assert.equal(parseStoredSession(null), null);
});

test("project token check rejects another project but accepts self-hosted tokens", () => {
  assert.equal(isProductProjectToken(ACCESS_TOKEN), true);
  assert.equal(isProductProjectToken(FOREIGN_TOKEN), false);
  assert.equal(isProductProjectToken(jwt({ sub: "user-1", role: "authenticated" })), true);
  assert.equal(isProductProjectToken(jwt({ iss: "https://other.supabase.co/auth/v1", role: "authenticated" })), false);
  assert.equal(isProductProjectToken("not-a-jwt"), true);
});

test("readProductSession selects only the Product project's key", () => {
  const other = memoryStorage({ "sb-other-project-auth-token": sessionJson() });
  assert.equal(readProductSession(other, NOW_MS), null);

  const foreignUnderProductKey = memoryStorage({ [SUPABASE_SESSION_KEY]: sessionJson({ access_token: FOREIGN_TOKEN }) });
  assert.equal(readProductSession(foreignUnderProductKey, NOW_MS), null);

  const product = memoryStorage({ [SUPABASE_SESSION_KEY]: sessionJson() });
  const session = readProductSession(product, NOW_MS);
  assert.equal(session.storageKey, SUPABASE_SESSION_KEY);
  assert.equal(session.expired, false);
  assert.equal(readProductSession(product, (NOW_S + 3601) * 1000).expired, true);
});

// ---- official SDK-backed session lifecycle ---------------------------------

test("SDK sign-in writes exactly the Product key with seconds-based expiry", async () => {
  const { client, storage } = makeClient();
  const { data, error } = await client.auth.signInWithPassword({
    email: "user@example.test",
    password: "correct horse",
  });
  assert.equal(error, null);
  assert.ok(data.session);
  assert.deepEqual([...storage.data.keys()], [SUPABASE_SESSION_KEY]);
  const stored = JSON.parse(storage.getItem(SUPABASE_SESSION_KEY));
  assert.equal(stored.access_token, ACCESS_TOKEN);
  assert.ok(stored.expires_at < 1e11, "expires_at is in seconds, not milliseconds");
  assert.ok(Date.now() > 1e12);
  const session = readProductSession(storage);
  assert.equal(session.accessToken, ACCESS_TOKEN);
  assert.equal(session.email, "user@example.test");
});

test("ensureProductSession returns a valid session without refreshing", async () => {
  const storage = memoryStorage({ [SUPABASE_SESSION_KEY]: sessionJson() });
  const fetchImpl = fakeFetch(authHandler());
  const { client } = makeClient({ storage, fetchImpl });
  const result = await ensureProductSession(client, { storage, now: () => NOW_MS });
  assert.equal(result.error, null);
  assert.equal(result.session.access_token, ACCESS_TOKEN);
  assert.equal(result.refreshed, false);
  assert.equal(fetchImpl.calls.length, 0);
});

test("ensureProductSession refreshes a session that is about to expire", async () => {
  const storage = memoryStorage({
    [SUPABASE_SESSION_KEY]: sessionJson({ expires_at: NOW_S + 10 }),
  });
  const fetchImpl = fakeFetch(authHandler());
  const { client } = makeClient({ storage, fetchImpl });
  const result = await ensureProductSession(client, { storage, now: () => NOW_MS });
  assert.equal(result.error, null);
  assert.ok(result.session);
  assert.ok(Number(result.session.expires_at) > NOW_S + 10);
  const stored = JSON.parse(storage.getItem(SUPABASE_SESSION_KEY));
  assert.ok(stored.expires_at > NOW_S + 10);
  assert.equal(stored.refresh_token, "refresh-3");
  assert.ok(fetchImpl.calls.some((call) => call.url.includes("grant_type=refresh_token")));
});

test("ensureProductSession clears the Product key when refresh fails", async () => {
  const storage = memoryStorage({
    [SUPABASE_SESSION_KEY]: sessionJson({ expires_at: NOW_S + 10 }),
  });
  const fetchImpl = fakeFetch(
    authHandler({ failRefresh: apiError({ error: "invalid_grant", description: "Invalid Refresh Token", code: "refresh_token_not_found" }) }),
  );
  const { client } = makeClient({ storage, fetchImpl });
  const result = await ensureProductSession(client, { storage, now: () => NOW_MS });
  assert.equal(result.session, null);
  assert.equal(storage.getItem(SUPABASE_SESSION_KEY), null);
});

test("ensureProductSession rejects a foreign session under the Product key before the SDK sees it", async () => {
  const storage = memoryStorage({
    [SUPABASE_SESSION_KEY]: sessionJson({ access_token: FOREIGN_TOKEN }),
  });
  const fetchImpl = fakeFetch(authHandler());
  const { client } = makeClient({ storage, fetchImpl });
  const result = await ensureProductSession(client, { storage, now: () => NOW_MS });
  assert.equal(result.session, null);
  assert.equal(storage.getItem(SUPABASE_SESSION_KEY), null);
  assert.equal(fetchImpl.calls.length, 0);
});

test("signOutProduct removes the Product session", async () => {
  const { client, storage } = makeClient();
  await client.auth.signInWithPassword({ email: "user@example.test", password: "correct horse" });
  assert.ok(storage.getItem(SUPABASE_SESSION_KEY));
  const { error } = await signOutProduct(client, storage);
  assert.equal(error, null);
  assert.equal(storage.getItem(SUPABASE_SESSION_KEY), null);
  const { data } = await client.auth.getSession();
  assert.equal(data.session, null);
});

test("signOutProduct clears the Product key even when the network logout fails", async () => {
  const storage = memoryStorage({ [SUPABASE_SESSION_KEY]: sessionJson() });
  const fetchImpl = fakeFetch(() => new Error("network down"));
  const { client } = makeClient({ storage, fetchImpl });
  await signOutProduct(client, storage);
  assert.equal(storage.getItem(SUPABASE_SESSION_KEY), null);
});

test("clearProductSession leaves other projects' keys alone", () => {
  const storage = memoryStorage({
    [SUPABASE_SESSION_KEY]: sessionJson(),
    "sb-other-project-auth-token": sessionJson(),
  });
  clearProductSession(storage);
  assert.equal(storage.getItem(SUPABASE_SESSION_KEY), null);
  assert.ok(storage.getItem("sb-other-project-auth-token"));
});

// ---- page controller --------------------------------------------------------

function element(id) {
  const listeners = new Map();
  return {
    id,
    textContent: "",
    value: "",
    hidden: false,
    disabled: false,
    dataset: {},
    addEventListener(type, handler) {
      const list = listeners.get(type) ?? [];
      list.push(handler);
      listeners.set(type, list);
    },
    async dispatch(type, event = {}) {
      for (const handler of listeners.get(type) ?? []) await handler(event);
    },
  };
}

function fakeDocument() {
  const ids = [
    "auth-root",
    "auth-status",
    "signin-form",
    "signin-email",
    "signin-password",
    "signin-submit",
    "signin-error",
    "google-signin",
    "session-view",
    "session-email",
    "signout-button",
  ];
  const elements = new Map(ids.map((id) => [id, element(id)]));
  // Mirror the hidden attributes of index.html.
  elements.get("signin-form").hidden = true;
  elements.get("session-view").hidden = true;
  return { elements, getElementById: (id) => elements.get(id) ?? null };
}

const PAGE_URL = new URL("https://panel.example.test/auth/");

test("mountAuthPage fails closed when the configuration is missing", async () => {
  const document = fakeDocument();
  const fetchImpl = fakeFetch(() => new Response("not found", { status: 404 }));
  const client = await mountAuthPage({ document, pageUrl: PAGE_URL, sdk, storage: memoryStorage(), fetchImpl });
  assert.equal(client, null);
  assert.equal(document.elements.get("auth-status").textContent, AUTH_MESSAGES.unconfigured);
  assert.equal(document.elements.get("signin-form").hidden, true);
});

test("mountAuthPage fails closed when the configuration holds a secret key", async () => {
  const document = fakeDocument();
  const fetchImpl = fakeFetch(authHandler({ config: { supabaseUrl: SUPABASE_URL, supabaseAnonKey: SECRET_KEY } }));
  const client = await mountAuthPage({ document, pageUrl: PAGE_URL, sdk, storage: memoryStorage(), fetchImpl });
  assert.equal(client, null);
  assert.equal(document.elements.get("auth-status").textContent, AUTH_MESSAGES.unconfigured);
});

test("mountAuthPage signs in, renders only the e-mail, and signs out", async () => {
  const document = fakeDocument();
  const storage = memoryStorage();
  const fetchImpl = fakeFetch(authHandler());
  const client = await mountAuthPage({ document, pageUrl: PAGE_URL, sdk, storage, fetchImpl, now: () => NOW_MS });
  assert.ok(client);
  assert.equal(document.elements.get("signin-form").hidden, false);
  assert.equal(document.elements.get("session-view").hidden, true);

  document.elements.get("signin-email").value = "user@example.test";
  document.elements.get("signin-password").value = "correct horse";
  await document.elements.get("signin-form").dispatch("submit", { preventDefault() {} });

  assert.equal(document.elements.get("signin-password").value, "");
  assert.equal(document.elements.get("signin-form").hidden, true);
  assert.equal(document.elements.get("session-view").hidden, false);
  assert.equal(document.elements.get("session-email").textContent, "user@example.test");
  const rendered = [...document.elements.values()].map((node) => node.textContent).join("\n");
  assert.ok(!rendered.includes(ACCESS_TOKEN));
  assert.ok(!rendered.includes("correct horse"));

  await document.elements.get("signout-button").dispatch("click");
  assert.equal(document.elements.get("session-view").hidden, true);
  assert.equal(document.elements.get("signin-form").hidden, false);
  assert.equal(storage.getItem(SUPABASE_SESSION_KEY), null);
});

test("mountAuthPage shows a generic error and clears the password on failed sign-in", async () => {
  const document = fakeDocument();
  const storage = memoryStorage();
  const fetchImpl = fakeFetch(
    authHandler({ failSignIn: apiError({ error: "invalid_grant", description: "Invalid login credentials", code: "invalid_credentials" }) }),
  );
  await mountAuthPage({ document, pageUrl: PAGE_URL, sdk, storage, fetchImpl, now: () => NOW_MS });

  document.elements.get("signin-email").value = "user@example.test";
  document.elements.get("signin-password").value = "wrong password";
  await document.elements.get("signin-form").dispatch("submit", { preventDefault() {} });

  assert.equal(document.elements.get("signin-password").value, "");
  assert.equal(document.elements.get("signin-error").textContent, AUTH_MESSAGES.invalidCredentials);
  assert.equal(document.elements.get("session-view").hidden, true);
  assert.equal(storage.getItem(SUPABASE_SESSION_KEY), null);
});

test("parseOAuthCallback accepts only bounded OAuth redirect parameters", () => {
  assert.equal(parseOAuthCallback(new URL("https://panel.example.test/auth/")), null);
  assert.equal(parseOAuthCallback("not a url"), null);
  assert.deepEqual(parseOAuthCallback(new URL("https://panel.example.test/auth/?code=abcd1234-efgh")), {
    kind: "code",
    code: "abcd1234-efgh",
  });
  const error = parseOAuthCallback(
    new URL("https://panel.example.test/auth/?error=access_denied&error_description=User%20denied"),
  );
  assert.equal(error.kind, "error");
  assert.equal(error.error, "access_denied");
  assert.equal(error.errorDescription, "User denied");
  assert.deepEqual(parseOAuthCallback(new URL("https://panel.example.test/auth/?code=x")), { kind: "invalid" });
  assert.deepEqual(parseOAuthCallback(new URL("https://panel.example.test/auth/?code=bad%20code")), { kind: "invalid" });
  // Error takes precedence over an accompanying code, and values are bounded.
  const both = parseOAuthCallback(new URL(`https://panel.example.test/auth/?error=server_error&code=abcd1234&error_description=${"x".repeat(500)}`));
  assert.equal(both.kind, "error");
  assert.equal(both.errorDescription.length, 200);
});

// ---- Google OAuth through the sign-in page ----------------------------------

const GOOGLE_REDIRECT = "https://panel.example.test/auth/";

async function seedPkce(storage, fetchImpl) {
  const { client } = makeClient({ storage, fetchImpl });
  await client.auth.signInWithOAuth({
    provider: "google",
    options: { redirectTo: GOOGLE_REDIRECT, skipBrowserRedirect: true },
  });
}

test("Google sign-in redirects to Supabase authorize with the canonical auth page", async () => {
  const document = fakeDocument();
  const storage = memoryStorage();
  const fetchImpl = fakeFetch(authHandler());
  const assigned = [];
  const location = { assign: (url) => assigned.push(url) };
  await mountAuthPage({ document, pageUrl: PAGE_URL, sdk, storage, fetchImpl, location, now: () => NOW_MS });

  await document.elements.get("google-signin").dispatch("click");

  assert.equal(assigned.length, 1);
  const url = new URL(assigned[0]);
  assert.equal(url.origin, SUPABASE_URL);
  assert.equal(url.pathname, "/auth/v1/authorize");
  assert.equal(url.searchParams.get("provider"), "google");
  assert.equal(url.searchParams.get("redirect_to"), GOOGLE_REDIRECT);
  // PKCE state lives only under the Product session namespace, never another key.
  const keys = [...storage.data.keys()];
  assert.ok(keys.length > 0);
  assert.ok(keys.every((key) => key.startsWith(SUPABASE_SESSION_KEY)));
  assert.ok(keys.some((key) => key.includes("code-verifier")));
});

test("OAuth callback exchanges the code, stores the session and cleans the URL", async () => {
  const storage = memoryStorage();
  const fetchImpl = fakeFetch(authHandler());
  await seedPkce(storage, fetchImpl);

  const document = fakeDocument();
  const historyCalls = [];
  const history = { replaceState: (...args) => historyCalls.push(args) };
  const callbackUrl = new URL(`${GOOGLE_REDIRECT}?code=abcd1234-efgh-5678`);
  const client = await mountAuthPage({
    document,
    pageUrl: callbackUrl,
    sdk,
    storage,
    fetchImpl,
    history,
    now: () => NOW_MS,
  });

  assert.equal(document.elements.get("session-view").hidden, false);
  assert.equal(document.elements.get("session-email").textContent, "user@example.test");
  assert.ok(storage.getItem(SUPABASE_SESSION_KEY));
  assert.equal(historyCalls.length, 1);
  assert.equal(historyCalls[0][2], GOOGLE_REDIRECT);
});

test("OAuth callback without a stored verifier fails closed and keeps the signed-out form", async () => {
  const document = fakeDocument();
  const storage = memoryStorage();
  const fetchImpl = fakeFetch(authHandler());
  await mountAuthPage({
    document,
    pageUrl: new URL(`${GOOGLE_REDIRECT}?code=abcd1234-efgh-5678`),
    sdk,
    storage,
    fetchImpl,
    now: () => NOW_MS,
  });

  assert.equal(storage.getItem(SUPABASE_SESSION_KEY), null);
  assert.equal(document.elements.get("session-view").hidden, true);
  assert.equal(document.elements.get("signin-form").hidden, false);
  assert.equal(document.elements.get("signin-error").textContent, AUTH_MESSAGES.generic);
});

test("OAuth error redirect shows a cancellation message and never calls the token endpoint", async () => {
  const document = fakeDocument();
  const fetchImpl = fakeFetch(authHandler());
  await mountAuthPage({
    document,
    pageUrl: new URL(`${GOOGLE_REDIRECT}?error=access_denied&error_description=User%20denied`),
    sdk,
    storage: memoryStorage(),
    fetchImpl,
    now: () => NOW_MS,
  });

  assert.equal(document.elements.get("signin-error").textContent, AUTH_MESSAGES.googleDenied);
  assert.ok(!fetchImpl.calls.some((call) => call.url.includes("/auth/v1/token")));
});

test("malformed OAuth code is rejected before any token exchange", async () => {
  const document = fakeDocument();
  const fetchImpl = fakeFetch(authHandler());
  await mountAuthPage({
    document,
    pageUrl: new URL(`${GOOGLE_REDIRECT}?code=x`),
    sdk,
    storage: memoryStorage(),
    fetchImpl,
    now: () => NOW_MS,
  });

  assert.equal(document.elements.get("signin-error").textContent, AUTH_MESSAGES.googleInvalid);
  assert.ok(!fetchImpl.calls.some((call) => call.url.includes("/auth/v1/token")));
});

// ---- fixed Plasmic Google entry and safe return ------------------------------

function fakeLocation() {
  const assigned = [];
  const replaced = [];
  return { assigned, replaced, assign: (url) => assigned.push(url), replace: (url) => replaced.push(url) };
}

test("the fixed /auth/?provider=google entry starts Google once after the session check", async () => {
  const document = fakeDocument();
  const location = fakeLocation();
  const fetchImpl = fakeFetch(authHandler());
  await mountAuthPage({
    document,
    pageUrl: new URL(`${GOOGLE_REDIRECT}?provider=google`),
    sdk,
    storage: memoryStorage(),
    fetchImpl,
    location,
    now: () => NOW_MS,
  });
  assert.equal(location.assigned.length, 1);
  const url = new URL(location.assigned[0]);
  assert.equal(url.pathname, "/auth/v1/authorize");
  assert.equal(url.searchParams.get("provider"), "google");
  assert.equal(url.searchParams.get("redirect_to"), GOOGLE_REDIRECT);
});

test("the entry does not start for another provider value", async () => {
  for (const query of ["provider=github", "provider=GOOGLE", "provider=", "provider=google%20", ""]) {
    const location = fakeLocation();
    await mountAuthPage({
      document: fakeDocument(),
      pageUrl: new URL(`${GOOGLE_REDIRECT}?${query}`),
      sdk,
      storage: memoryStorage(),
      fetchImpl: fakeFetch(authHandler()),
      location,
      now: () => NOW_MS,
    });
    assert.equal(location.assigned.length, 0, query);
  }
});

test("the entry does not loop for an existing session", async () => {
  const document = fakeDocument();
  const location = fakeLocation();
  const storage = memoryStorage({ [SUPABASE_SESSION_KEY]: sessionJson() });
  await mountAuthPage({
    document,
    pageUrl: new URL(`${GOOGLE_REDIRECT}?provider=google`),
    sdk,
    storage,
    fetchImpl: fakeFetch(authHandler()),
    location,
    now: () => NOW_MS,
  });
  assert.equal(location.assigned.length, 0);
  assert.equal(document.elements.get("session-view").hidden, false);
});

test("the entry does not loop after an OAuth error redirect", async () => {
  const location = fakeLocation();
  await mountAuthPage({
    document: fakeDocument(),
    pageUrl: new URL(`${GOOGLE_REDIRECT}?provider=google&error=access_denied`),
    sdk,
    storage: memoryStorage(),
    fetchImpl: fakeFetch(authHandler()),
    location,
    now: () => NOW_MS,
  });
  assert.equal(location.assigned.length, 0);
  assert.equal(location.replaced.length, 0);
});

test("a successful exchange returns to / and ignores an untrusted redirect parameter", async () => {
  const storage = memoryStorage();
  const fetchImpl = fakeFetch(authHandler());
  await seedPkce(storage, fetchImpl);

  const document = fakeDocument();
  const location = fakeLocation();
  const history = { replaceState: () => {} };
  await mountAuthPage({
    document,
    pageUrl: new URL(`${GOOGLE_REDIRECT}?code=abcd1234-efgh-5678&redirect_to=https%3A%2F%2Fevil.example%2F`),
    sdk,
    storage,
    fetchImpl,
    location,
    history,
    now: () => NOW_MS,
  });
  assert.deepEqual(location.replaced, ["/"]);
  assert.equal(document.elements.get("session-view").hidden, false);
});

test("a rejected exchange stays on the page and never returns to /", async () => {
  const document = fakeDocument();
  const location = fakeLocation();
  await mountAuthPage({
    document,
    pageUrl: new URL(`${GOOGLE_REDIRECT}?code=abcd1234-efgh-5678`),
    sdk,
    storage: memoryStorage(),
    fetchImpl: fakeFetch(authHandler()),
    location,
    now: () => NOW_MS,
  });
  assert.deepEqual(location.replaced, []);
  assert.equal(document.elements.get("session-view").hidden, true);
});

test("authErrorMessage maps SDK errors without echoing their text", () => {
  assert.equal(authErrorMessage({ code: "invalid_credentials", message: "Invalid login credentials" }), AUTH_MESSAGES.invalidCredentials);
  assert.equal(authErrorMessage({ code: "email_not_confirmed", message: "Email not confirmed" }), AUTH_MESSAGES.unconfirmed);
  assert.equal(authErrorMessage({ status: 429, message: "Too many requests" }), AUTH_MESSAGES.rateLimit);
  assert.equal(authErrorMessage({ status: 502, message: "Bad gateway" }), AUTH_MESSAGES.network);
  assert.equal(authErrorMessage(new TypeError("Failed to fetch")), AUTH_MESSAGES.network);
  const secret = "super-secret-password";
  assert.equal(authErrorMessage({ message: `boom ${secret}` }), AUTH_MESSAGES.generic);
});
