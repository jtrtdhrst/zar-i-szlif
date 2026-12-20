// Pure, DOM-free rules for the Product OAuth consent screen.
// Every rule here is exercised by app/web/scripts/oauth-consent-test.mjs.

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const AUTHORIZATION_ID = /^[A-Za-z0-9_-]{1,200}$/;
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;

const SCOPE_LABELS = new Map([
  ["openid", "Identyfikacja konta"],
  ["email", "Adres e-mail"],
  ["profile", "Profil"],
]);

export function isLoopbackHost(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname).toLowerCase());
}

// A Supabase base URL is an origin only: scheme + host (+ port), HTTPS except loopback.
export function parseSupabaseOrigin(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
  if (url.protocol === "https:") return url.origin;
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return url.origin;
  return null;
}

function jwtPayload(value) {
  const parts = String(value).split(".");
  if (parts.length !== 3) return null;
  try {
    const padded = parts[1].replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(parts[1].length / 4) * 4, "=");
    return JSON.parse(atob(padded));
  } catch {
    return null;
  }
}

// The browser may hold the anon/publishable key, never a secret or service-role key.
export function isSecretKey(value) {
  if (typeof value !== "string") return false;
  if (value.startsWith("sb_secret_")) return true;
  const payload = jwtPayload(value);
  return payload !== null && payload.role === "service_role";
}

export function parseAnonKey(value) {
  if (typeof value !== "string") return null;
  const key = value.trim();
  if (key === "" || key.length > 4096 || !PRINTABLE_ASCII.test(key)) return null;
  if (isSecretKey(key)) return null;
  return key;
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

export function parseStoredSession(raw) {
  if (typeof raw !== "string" || raw === "") return null;
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const accessToken = typeof value.access_token === "string" ? value.access_token : "";
  const refreshToken = typeof value.refresh_token === "string" ? value.refresh_token : "";
  const expiresAt = Number(value.expires_at);
  const email = typeof value.user?.email === "string" ? value.user.email : "";
  if (accessToken === "" || !Number.isFinite(expiresAt) || expiresAt <= 0) return null;
  return { access_token: accessToken, refresh_token: refreshToken, expires_at: expiresAt, user: { email } };
}

export function serializeSession(session) {
  return JSON.stringify({
    access_token: session.access_token,
    refresh_token: session.refresh_token,
    expires_at: session.expires_at,
    user: { email: session.user?.email ?? "" },
  });
}
