// Consent-specific, DOM-free rules for the Product OAuth consent screen.
// Supabase URL/key and session-format rules are shared with Product Web in
// ../../auth/session.js; nothing here duplicates them.

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const AUTHORIZATION_ID = /^[A-Za-z0-9_-]{1,200}$/;
// Same bound and charset as the Product Auth PKCE callback contract.
const OAUTH_CODE = /^[A-Za-z0-9._~-]{8,512}$/;

const SCOPE_LABELS = new Map([
  ["openid", "Identyfikacja konta"],
  ["email", "Adres e-mail"],
  ["profile", "Profil"],
]);

function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname).toLowerCase());
}

export function parseAuthorizationId(value) {
  if (typeof value !== "string") return null;
  const id = value.trim();
  return AUTHORIZATION_ID.test(id) ? id : null;
}

export function scopeList(scope) {
  if (typeof scope !== "string") return [];
  return [...new Set(scope.split(/\s+/).filter(Boolean))];
}

export function describeScope(scope) {
  const label = SCOPE_LABELS.get(scope);
  return label ? `${scope} · ${label}` : scope;
}

// Supabase Auth returns `?code=…` after a successful Google sign-in and
// `?error=…` after a rejection. Mirrors the Product Auth PKCE callback
// contract (ZARI-722), so the consent page reads the same callback shape.
export function parseConsentCallback(pageUrl) {
  let url;
  try {
    url = pageUrl instanceof URL ? pageUrl : new URL(String(pageUrl));
  } catch {
    return null;
  }
  const params = url.searchParams;
  const error = params.get("error");
  if (error) return { kind: "error", error: error.slice(0, 64) };
  const code = params.get("code");
  if (!code) return null;
  return OAUTH_CODE.test(code) ? { kind: "code", code } : { kind: "invalid" };
}

// The pending consent request survives the OAuth round trip and a refresh:
// callback parameters are dropped and only the validated authorization_id
// is kept.
export function consentRequestUrl(pageUrl) {
  let url;
  try {
    url = new URL(String(pageUrl));
  } catch {
    return null;
  }
  const authorizationId = parseAuthorizationId(url.searchParams.get("authorization_id"));
  url.search = "";
  url.hash = "";
  if (authorizationId) url.searchParams.set("authorization_id", authorizationId);
  return url.href;
}

// Only the Product Supabase authorize URL may be followed, and only when it
// carries a PKCE challenge: without one Supabase would return the session
// tokens in the URL fragment instead of a one-time code.
export function safeOAuthTarget(value, expectedOrigin) {
  if (typeof value !== "string" || value === "" || !expectedOrigin) return null;
  let url;
  let origin;
  try {
    url = new URL(value);
    origin = new URL(expectedOrigin).origin;
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.origin !== origin) return null;
  if (url.searchParams.get("provider") !== "google") return null;
  if (!url.searchParams.get("code_challenge")) return null;
  return url.href;
}

// Only an absolute HTTPS URL (loopback HTTP for local development) may be
// navigated to, and it must stay on the registered redirect origin and path.
export function safeRedirectTarget(value, expectedRedirectUri) {
  if (typeof value !== "string" || value === "") return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) return null;
  if (expectedRedirectUri) {
    let expected;
    try {
      expected = new URL(expectedRedirectUri);
    } catch {
      return null;
    }
    if (expected.username || expected.password) return null;
    if (url.origin !== expected.origin || url.pathname !== expected.pathname) return null;
  }
  return url.href;
}
