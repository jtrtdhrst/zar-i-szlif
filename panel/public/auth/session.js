// Shared first-party Supabase session for Product Web.
//
// Product Web uses ONE Supabase project. The official SDK persists the
// session in localStorage under `sb-<project-ref>-auth-token` with
// `expires_at` in SECONDS (Unix epoch). This module is the only place that
// names that key and project, so every consumer (sign-in page, personal
// tasks, OAuth consent) selects the same session and never another
// project's.

export const PRODUCT_SUPABASE_PROJECT_REF = "r2gnunvpkqwmuew1tupbf7lx";
// The reviewed public origin of the Product Supabase gateway. Production
// configuration must point here; loopback HTTP stays available for isolated
// development and tests.
export const PRODUCT_SUPABASE_ORIGIN = "https://supabase-staging.51.89.174.58.sslip.io";
export const SUPABASE_SESSION_KEY = `sb-${PRODUCT_SUPABASE_PROJECT_REF}-auth-token`;
export const PUBLISHABLE_KEY_PREFIX = "sb_publishable_";
// Refresh a little before expiry so a request never starts with a dead token.
export const SESSION_REFRESH_SKEW_MS = 30_000;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function parseSupabaseOrigin(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) return url.origin;
  if (url.protocol === "https:" && url.origin === PRODUCT_SUPABASE_ORIGIN) return url.origin;
  return null;
}

function decodeBase64Url(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  return atob(padded);
}

function jwtPayload(token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(decodeBase64Url(parts[1]));
  } catch {
    return null;
  }
}

function jwtClaim(token, claim) {
  const payload = jwtPayload(token);
  return typeof payload?.[claim] === "string" ? payload[claim] : null;
}

// Reject anything that is not a publishable/anon key: a secret key must
// never reach a public page. Normalize before checking so a whitespace-
// prefixed secret cannot slip through and be trimmed into a valid-looking key.
export function isSecretKey(value) {
  if (typeof value !== "string") return false;
  const key = value.trim();
  if (key.startsWith("sb_secret_")) return true;
  return jwtClaim(key, "role") === "service_role";
}

// Accepts only the public client key formats Supabase issues: the publishable
// key (`sb_publishable_…`) and a legacy anon JWT. A malformed key, an
// arbitrary string or any secret/service-role key is rejected.
export function parsePublishableKey(value) {
  if (typeof value !== "string") return null;
  const key = value.trim();
  if (key === "" || isSecretKey(key)) return null;
  if (key.startsWith(PUBLISHABLE_KEY_PREFIX)) {
    const suffix = key.slice(PUBLISHABLE_KEY_PREFIX.length);
    return /^[A-Za-z0-9_-]+$/.test(suffix) ? key : null;
  }
  if (jwtClaim(key, "role") !== "anon") return null;
  const ref = jwtClaim(key, "ref");
  return ref && ref !== PRODUCT_SUPABASE_PROJECT_REF ? null : key;
}

// Returns { supabaseUrl, supabaseAnonKey } or null (fail closed).
export function parseAuthConfig(raw) {
  if (!raw || typeof raw !== "object") return null;
  const supabaseUrl = parseSupabaseOrigin(raw.supabaseUrl);
  const supabaseAnonKey = parsePublishableKey(raw.supabaseAnonKey);
  if (!supabaseUrl || !supabaseAnonKey) return null;
  return { supabaseUrl, supabaseAnonKey };
}

// The SDK stores the object it returns from the token endpoint. Accept that
// shape (`{ access_token, expires_at, ... }`), a `currentSession` wrapper and
// the legacy array form. `expires_at` is SECONDS, matching the SDK.
export function parseStoredSession(raw) {
  if (typeof raw !== "string" || raw === "") return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const value = Array.isArray(parsed)
    ? { access_token: parsed[0], refresh_token: parsed[1], expires_at: parsed[2], user: parsed[3] }
    : parsed?.currentSession ?? parsed;
  const accessToken = typeof value?.access_token === "string" ? value.access_token : "";
  const expiresAt = Number(value?.expires_at);
  if (accessToken === "" || !Number.isFinite(expiresAt) || expiresAt <= 0) return null;
  return {
    accessToken,
    refreshToken: typeof value.refresh_token === "string" ? value.refresh_token : "",
    expiresAt,
    userId: typeof value.user?.id === "string" ? value.user.id : "",
    email: typeof value.user?.email === "string" ? value.user.email : "",
  };
}

// Best effort, unsigned: the client cannot verify the token signature, but it
// can refuse a token that positively belongs to another project. Hosted
// Supabase puts the project ref in `ref`; self-hosted tokens may carry no
// ref at all, which is accepted (the exact storage key is the primary guard).
export function isProductProjectToken(accessToken, projectRef = PRODUCT_SUPABASE_PROJECT_REF) {
  const ref = jwtClaim(accessToken, "ref");
  if (ref && ref !== projectRef) return false;
  const issuer = jwtClaim(accessToken, "iss");
  if (issuer) {
    let host;
    try {
      host = new URL(issuer).host;
    } catch {
      return false;
    }
    if (host.endsWith(".supabase.co") && host.split(".")[0] !== projectRef) return false;
  }
  return true;
}

export function readProductSession(storage, now = Date.now()) {
  if (!storage || typeof storage.getItem !== "function") return null;
  let raw;
  try {
    raw = storage.getItem(SUPABASE_SESSION_KEY);
  } catch {
    return null;
  }
  const session = parseStoredSession(raw);
  if (!session || !isProductProjectToken(session.accessToken)) return null;
  const expiresAtMs = session.expiresAt * 1000;
  return { ...session, expiresAtMs, expired: expiresAtMs <= now, storageKey: SUPABASE_SESSION_KEY };
}

export function clearProductSession(storage) {
  try {
    storage?.removeItem?.(SUPABASE_SESSION_KEY);
  } catch {
    // Storage can be unavailable (privacy mode); nothing to clear then.
  }
}

// One explicit client for Product Web: the official SDK, the Product
// project's URL and publishable key, and the shared storage key.
export function createProductAuthClient({ sdk, config, storage, fetchImpl }) {
  if (!sdk || typeof sdk.createClient !== "function") {
    throw new Error("Supabase SDK is unavailable.");
  }
  const auth = parseAuthConfig(config);
  if (!auth) throw new Error("Supabase configuration is unavailable.");
  const options = {
    auth: {
      storage,
      storageKey: SUPABASE_SESSION_KEY,
      persistSession: true,
      autoRefreshToken: false,
      detectSessionInUrl: false,
      // The sign-in page completes the OAuth redirect itself through
      // parseOAuthCallback + exchangeCodeForSession, so the flow must be PKCE
      // (a `?code=` callback), never the SDK default implicit `#access_token`.
      flowType: "pkce",
    },
  };
  if (typeof fetchImpl === "function") options.global = { fetch: fetchImpl };
  return sdk.createClient(auth.supabaseUrl, auth.supabaseAnonKey, options);
}

// Returns an existing Product session, refreshing it when it is close to
// expiry. The stored value is validated BEFORE the SDK sees it, so a token
// copied under the Product key from another project is never adopted.
export async function ensureProductSession(client, { storage, now = Date.now, skewMs = SESSION_REFRESH_SKEW_MS } = {}) {
  const stored = readProductSession(storage, now());
  if (!stored) {
    clearProductSession(storage);
    return { session: null, error: null, refreshed: false };
  }
  const { data, error } = await client.auth.getSession();
  if (error || !data?.session) {
    clearProductSession(storage);
    return { session: null, error: error ?? new Error("No stored session."), refreshed: false };
  }
  let session = data.session;
  if (Number(session.expires_at) * 1000 - skewMs <= now()) {
    const result = await client.auth.refreshSession();
    if (result.error || !result.data?.session) {
      clearProductSession(storage);
      return { session: null, error: result.error ?? new Error("Session refresh failed."), refreshed: false };
    }
    session = result.data.session;
    return { session, error: null, refreshed: true };
  }
  return { session, error: null, refreshed: false };
}

// Sign out through the SDK, then always drop the Product key locally: a
// network failure must not leave a usable session behind. Other projects'
// keys are never touched.
export async function signOutProduct(client, storage) {
  let error = null;
  try {
    const result = await client.auth.signOut();
    error = result?.error ?? null;
  } catch (cause) {
    error = cause;
  } finally {
    clearProductSession(storage);
  }
  return { error };
}

// Supabase Auth appends `?code=…` to the redirect URL after a successful
// OAuth sign-in and `?error=…&error_description=…` after a rejection. The code
// is opaque and short-lived; it is bounded and charset-checked before it is
// handed to the SDK. Returns null when the URL carries no OAuth callback at
// all, so a plain page load is never mistaken for one.
const OAUTH_CODE_PATTERN = /^[A-Za-z0-9._~-]{8,512}$/;

export function parseOAuthCallback(pageUrl) {
  let url;
  try {
    url = pageUrl instanceof URL ? pageUrl : new URL(String(pageUrl));
  } catch {
    return null;
  }
  const params = url.searchParams;
  const error = params.get("error");
  if (error) {
    return {
      kind: "error",
      error: error.slice(0, 64),
      errorDescription: (params.get("error_description") ?? "").slice(0, 200),
    };
  }
  const code = params.get("code");
  if (!code) return null;
  return OAUTH_CODE_PATTERN.test(code) ? { kind: "code", code } : { kind: "invalid" };
}
