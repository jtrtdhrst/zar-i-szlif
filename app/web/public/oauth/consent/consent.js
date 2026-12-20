import {
  describeScope,
  parseAnonKey,
  parseAuthorizationId,
  parseStoredSession,
  parseSupabaseOrigin,
  safeRedirectTarget,
  scopeList,
  serializeSession,
} from "./consent-core.js";
import { createSupabaseAuthClient } from "./supabase-auth-client.js";

const SESSION_KEY = "kompas-oauth-consent-session-v1";
const REFRESH_WINDOW_MS = 30_000;

export async function mountConsent({ document, pageUrl, fetchImpl = fetch, storage, navigate, now = Date.now }) {
  const el = (id) => document.getElementById(id);
  const root = el("consent-root");
  const setState = (state) => {
    if (root) root.dataset.state = state;
  };
  const text = (id, value) => {
    const node = el(id);
    if (node) node.textContent = value;
  };
  const visible = (id, shown) => {
    const node = el(id);
    if (node) node.hidden = !shown;
  };
  const disable = (id, value) => {
    const node = el(id);
    if (node) node.disabled = value;
  };

  const terminal = (message) => {
    setState("error");
    text("consent-status", message);
    visible("consent-details", false);
    visible("signin-form", false);
    visible("decision-form", false);
  };

  const authorizationId = parseAuthorizationId(pageUrl.searchParams.get("authorization_id"));
  if (!authorizationId) {
    terminal("Ten link nie zawiera prawidłowego żądania autoryzacji.");
    return;
  }

  const configBase = new URL(pageUrl.href);
  if (!configBase.pathname.endsWith("/")) configBase.pathname += "/";
  let config = null;
  try {
    const response = await fetchImpl(new URL("config.json", configBase).href, {
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    });
    if (response.ok) config = await response.json();
  } catch {
    config = null;
  }
  const supabaseUrl = parseSupabaseOrigin(config?.supabaseUrl);
  const anonKey = parseAnonKey(config?.supabaseAnonKey);
  if (!supabaseUrl || !anonKey) {
    terminal("Strona autoryzacji nie jest skonfigurowana.");
    return;
  }

  const client = createSupabaseAuthClient({ supabaseUrl, anonKey, fetchImpl, now });
  let session = readSession();
  let expectedRedirectUri = null;
  let signingIn = false;
  let busy = false;

  function readSession() {
    try {
      return parseStoredSession(storage?.getItem(SESSION_KEY) ?? null);
    } catch {
      return null;
    }
  }

  function writeSession(value) {
    try {
      if (value) storage?.setItem(SESSION_KEY, serializeSession(value));
      else storage?.removeItem(SESSION_KEY);
    } catch {
      // Storage is optional: the consent flow still works in this tab.
    }
  }

  function showSignIn(message) {
    setState("signin");
    text("consent-status", message);
    visible("consent-details", false);
    visible("decision-form", false);
    visible("signin-form", true);
  }

  async function loadDetails() {
    text("consent-error", "");
    if (!session) {
      showSignIn("Zaloguj się, aby zatwierdzić dostęp dla aplikacji.");
      return;
    }
    setState("loading");
    text("consent-status", "Sprawdzanie żądania autoryzacji…");
    const { data, error } = await client.getAuthorizationDetails(authorizationId, session.access_token);
    if (error) {
      if (error.status === 401) {
        session = null;
        writeSession(null);
        showSignIn("Sesja wygasła. Zaloguj się ponownie.");
        return;
      }
      terminal("Żądanie autoryzacji jest nieprawidłowe lub wygasło.");
      return;
    }
    // A previously granted consent is auto-approved and answered with the final redirect.
    if (data && typeof data.redirect_url === "string" && !data.authorization_id) {
      const target = safeRedirectTarget(data.redirect_url, null);
      if (!target) {
        terminal("Nie można bezpiecznie przekierować do aplikacji.");
        return;
      }
      navigate(target);
      return;
    }
    if (!data || data.authorization_id !== authorizationId) {
      terminal("Żądanie autoryzacji jest nieprawidłowe lub wygasło.");
      return;
    }
    expectedRedirectUri = typeof data.redirect_uri === "string" ? data.redirect_uri : null;
    text("consent-client-name", data.client?.name || "Nieznana aplikacja");
    text("consent-client-uri", data.client?.uri || "—");
    text("consent-user-email", data.user?.email || session.user?.email || "—");
    text("consent-scopes", scopeList(data.scope).map(describeScope).join(" · ") || "Brak dodatkowych uprawnień");
    text("consent-redirect", data.redirect_uri || "—");
    text("consent-status", "Aplikacja prosi o dostęp do Twojego konta.");
    visible("consent-details", true);
    visible("signin-form", false);
    visible("decision-form", true);
    setState("ready");
  }

  async function decide(action) {
    if (!session || busy) return;
    busy = true;
    text("consent-error", "");
    disable("consent-approve", true);
    disable("consent-deny", true);
    const result =
      action === "approve"
        ? await client.approveAuthorization(authorizationId, session.access_token)
        : await client.denyAuthorization(authorizationId, session.access_token);
    busy = false;
    disable("consent-approve", false);
    disable("consent-deny", false);
    if (result.error) {
      if (result.error.status === 401) {
        session = null;
        writeSession(null);
        showSignIn("Sesja wygasła. Zaloguj się ponownie.");
        return;
      }
      text("consent-error", "Nie udało się zakończyć autoryzacji. Spróbuj ponownie.");
      return;
    }
    const target = safeRedirectTarget(result.data?.redirect_url, expectedRedirectUri);
    if (!target) {
      terminal("Nie można bezpiecznie przekierować do aplikacji.");
      return;
    }
    navigate(target);
  }

  el("signin-form")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (signingIn) return;
    text("signin-error", "");
    const email = String(el("signin-email")?.value ?? "").trim();
    const passwordInput = el("signin-password");
    const password = String(passwordInput?.value ?? "");
    if (passwordInput) passwordInput.value = "";
    if (!email || !password) {
      text("signin-error", "Podaj adres e-mail i hasło.");
      return;
    }
    signingIn = true;
    disable("signin-submit", true);
    const { data, error } = await client.signInWithPassword(email, password);
    signingIn = false;
    disable("signin-submit", false);
    if (error || !data) {
      text("signin-error", "Nie udało się zalogować. Sprawdź dane i spróbuj ponownie.");
      return;
    }
    session = data;
    writeSession(session);
    await loadDetails();
  });

  el("consent-approve")?.addEventListener("click", () => decide("approve"));
  el("consent-deny")?.addEventListener("click", () => decide("deny"));

  if (session && session.expires_at <= now() + REFRESH_WINDOW_MS) {
    const { data, error } = await client.refreshSession(session.refresh_token);
    if (error || !data) {
      session = null;
      writeSession(null);
    } else {
      session = data;
      writeSession(session);
    }
  }

  await loadDetails();
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  mountConsent({
    document,
    pageUrl: new URL(window.location.href),
    storage: window.sessionStorage,
    navigate: (href) => window.location.assign(href),
  }).catch(() => {
    const status = document.getElementById("consent-status");
    if (status) status.textContent = "Nie udało się wczytać strony autoryzacji.";
  });
}
