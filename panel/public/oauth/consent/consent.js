import {
  clearProductSession,
  createProductAuthClient,
  ensureProductSession,
  parseAuthConfig,
} from "../../auth/session.js";
import {
  consentRequestUrl,
  describeScope,
  parseAuthorizationId,
  parseConsentCallback,
  safeOAuthTarget,
  safeRedirectTarget,
  scopeList,
} from "./consent-core.js";

const GOOGLE_FAILED = "Nie udało się zalogować przez Google. Spróbuj ponownie.";

export async function mountConsent({
  document,
  pageUrl,
  fetchImpl,
  storage,
  navigate,
  createClient,
  history,
  now = Date.now,
}) {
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

  // Bind before any early return: a terminal state must never fall back to a
  // native GET submit that would put a typed password in the URL.
  el("signin-form")?.addEventListener("submit", (event) => event.preventDefault());
  el("decision-form")?.addEventListener("submit", (event) => event.preventDefault());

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
    const response = await (fetchImpl ?? fetch)(new URL("config.json", configBase).href, {
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    });
    if (response.ok) config = await response.json();
  } catch {
    config = null;
  }
  const authConfig = parseAuthConfig(config);
  if (!authConfig) {
    terminal("Strona autoryzacji nie jest skonfigurowana.");
    return;
  }

  let client;
  try {
    client = createProductAuthClient({ sdk: { createClient }, config: authConfig, storage, fetchImpl });
  } catch {
    terminal("Nie udało się wczytać biblioteki autoryzacji.");
    return;
  }

  let session = null;
  let expectedRedirectUri = null;
  let signingIn = false;
  let busy = false;
  let callbackMessage = "";

  // Complete a Google/OAuth redirect before reading the stored session. The
  // code is single-use, so callback parameters are removed from the URL at
  // once, whether the exchange succeeds or not; authorization_id is kept so a
  // refresh still resumes the same consent request.
  const callback = parseConsentCallback(pageUrl);
  if (callback) {
    if (callback.kind === "code") {
      try {
        const { error } = await client.auth.exchangeCodeForSession(callback.code);
        if (error) callbackMessage = GOOGLE_FAILED;
      } catch {
        callbackMessage = GOOGLE_FAILED;
      }
    } else if (callback.kind === "invalid") {
      callbackMessage = "Nieprawidłowy link logowania. Spróbuj ponownie.";
    } else if (callback.error === "access_denied") {
      callbackMessage = "Logowanie przez Google zostało anulowane.";
    } else {
      callbackMessage = GOOGLE_FAILED;
    }
    try {
      const clean = consentRequestUrl(pageUrl);
      if (clean) history?.replaceState?.(null, "", clean);
    } catch {
      // A spent code left in the URL is harmless; the session state is unaffected.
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
      const result = await ensureProductSession(client, { storage, now });
      session = result.session;
    }
    if (!session) {
      showSignIn(callbackMessage || "Zaloguj się, aby zatwierdzić dostęp dla aplikacji.");
      callbackMessage = "";
      return;
    }
    setState("loading");
    text("consent-status", "Sprawdzanie żądania autoryzacji…");
    const { data, error } = await client.auth.oauth.getAuthorizationDetails(authorizationId);
    if (error) {
      if (error.status === 401 || error.name === "AuthSessionMissingError") {
        clearProductSession(storage);
        session = null;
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
        ? await client.auth.oauth.approveAuthorization(authorizationId)
        : await client.auth.oauth.denyAuthorization(authorizationId);
    busy = false;
    disable("consent-approve", false);
    disable("consent-deny", false);
    if (result.error) {
      if (result.error.status === 401) {
        clearProductSession(storage);
        session = null;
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

  el("google-signin")?.addEventListener("click", async () => {
    if (signingIn) return;
    signingIn = true;
    text("signin-error", "");
    disable("google-signin", true);
    try {
      // Return to this exact consent request (same origin, authorization_id
      // preserved) so the approval resumes after the Google round trip.
      const redirectTo = consentRequestUrl(pageUrl);
      const { data, error } = await client.auth.signInWithOAuth({
        provider: "google",
        options: { redirectTo, skipBrowserRedirect: true },
      });
      const target = safeOAuthTarget(data?.url, authConfig.supabaseUrl);
      if (error || !target) {
        text("signin-error", GOOGLE_FAILED);
        return;
      }
      navigate(target);
    } catch {
      text("signin-error", GOOGLE_FAILED);
    } finally {
      signingIn = false;
      disable("google-signin", false);
    }
  });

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
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    signingIn = false;
    disable("signin-submit", false);
    if (error || !data.session) {
      text("signin-error", "Nie udało się zalogować. Sprawdź dane i spróbuj ponownie.");
      return;
    }
    session = data.session;
    await loadDetails();
  });

  el("consent-approve")?.addEventListener("click", () => decide("approve"));
  el("consent-deny")?.addEventListener("click", () => decide("deny"));

  await loadDetails();
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  mountConsent({
    document,
    pageUrl: new URL(window.location.href),
    storage: window.localStorage,
    navigate: (href) => window.location.assign(href),
    createClient: globalThis.supabase?.createClient,
    history: window.history,
  }).catch(() => {
    const status = document.getElementById("consent-status");
    if (status) status.textContent = "Nie udało się wczytać strony autoryzacji.";
  });
}
