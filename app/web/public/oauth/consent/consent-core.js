// Consent-specific, DOM-free rules for the Product OAuth consent screen.
// Supabase URL/key and session-format rules are shared with Product Web in
// ../../auth/session.js; nothing here duplicates them.

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const AUTHORIZATION_ID = /^[A-Za-z0-9_-]{1,200}$/;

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
