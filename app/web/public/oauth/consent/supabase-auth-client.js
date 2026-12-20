// Minimal Supabase Auth client for the consent screen.
// It implements the same HTTP contract as the native SDK's OAuth methods
// (getAuthorizationDetails, approveAuthorization, denyAuthorization) plus the
// password/refresh token grants used to obtain the user's session. The SDK is
// not a dependency of this workspace, so the documented endpoints are called
// directly; oauth-consent-test.mjs pins every request and response shape.

const REQUEST_TIMEOUT_HINT = "network_error";

function normalizeSession(payload, now) {
  if (!payload || typeof payload !== "object") return null;
  const accessToken = typeof payload.access_token === "string" ? payload.access_token : "";
  if (accessToken === "") return null;
  const expiresIn = Number(payload.expires_in);
  const expiresAtSeconds =
    Number(payload.expires_at) ||
    (Number.isFinite(expiresIn) && expiresIn > 0 ? Math.floor(now / 1000) + expiresIn : 0);
  if (!Number.isFinite(expiresAtSeconds) || expiresAtSeconds <= 0) return null;
  return {
    access_token: accessToken,
    refresh_token: typeof payload.refresh_token === "string" ? payload.refresh_token : "",
    expires_at: expiresAtSeconds * 1000,
    user: { email: typeof payload.user?.email === "string" ? payload.user.email : "" },
  };
}

export function createSupabaseAuthClient({ supabaseUrl, anonKey, fetchImpl = fetch, now = Date.now }) {
  const base = String(supabaseUrl).replace(/\/+$/, "");

  async function request(path, { method = "GET", accessToken, body } = {}) {
    const headers = {
      apikey: anonKey,
      Authorization: `Bearer ${accessToken || anonKey}`,
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let response;
    try {
      response = await fetchImpl(`${base}/auth/v1${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
      });
    } catch {
      return { data: null, error: { code: REQUEST_TIMEOUT_HINT, status: 0 } };
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const code = payload && typeof payload.error_code === "string" ? payload.error_code : "request_failed";
      return { data: null, error: { code, status: Number(response.status) || 0 } };
    }
    return { data: payload, error: null };
  }

  async function sessionGrant(path, body) {
    const result = await request(path, { method: "POST", body });
    if (result.error) return result;
    const session = normalizeSession(result.data, now());
    if (!session) return { data: null, error: { code: "invalid_session", status: 0 } };
    return { data: session, error: null };
  }

  const decide = (action) => (authorizationId, accessToken) =>
    request(`/oauth/authorizations/${encodeURIComponent(authorizationId)}/consent`, {
      method: "POST",
      accessToken,
      body: { action },
    });

  return {
    signInWithPassword(email, password) {
      return sessionGrant("/token?grant_type=password", { email, password });
    },
    refreshSession(refreshToken) {
      if (typeof refreshToken !== "string" || refreshToken === "") {
        return Promise.resolve({ data: null, error: { code: "no_refresh_token", status: 401 } });
      }
      return sessionGrant("/token?grant_type=refresh_token", { refresh_token: refreshToken });
    },
    getAuthorizationDetails(authorizationId, accessToken) {
      return request(`/oauth/authorizations/${encodeURIComponent(authorizationId)}`, { accessToken });
    },
    approveAuthorization: decide("approve"),
    denyAuthorization: decide("deny"),
  };
}
