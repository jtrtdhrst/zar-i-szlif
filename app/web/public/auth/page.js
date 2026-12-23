// Sign-in / sign-out page controller. The page is a thin DOM layer over the
// shared session adapter in ./session.js; it never renders tokens.
import {
  createProductAuthClient,
  ensureProductSession,
  parseAuthConfig,
  parseOAuthCallback,
  signOutProduct,
} from "./session.js";

export const AUTH_MESSAGES = {
  loading: "Wczytywanie…",
  unconfigured: "Strona logowania nie jest skonfigurowana.",
  signedOut: "Zaloguj się, aby korzystać z konta.",
  signedIn: "Sesja Supabase aktywna.",
  signedOutSuccess: "Wylogowano. Zaloguj się ponownie.",
  missing: "Podaj adres e-mail i hasło.",
  invalidCredentials: "Nieprawidłowy adres e-mail lub hasło.",
  unconfirmed: "Potwierdź adres e-mail, aby się zalogować.",
  rateLimit: "Zbyt wiele prób. Odczekaj chwilę i spróbuj ponownie.",
  network: "Brak połączenia z usługą logowania. Spróbuj ponownie.",
  generic: "Nie udało się zalogować. Spróbuj ponownie.",
  googleDenied: "Logowanie przez Google zostało anulowane.",
  googleInvalid: "Nieprawidłowy link logowania. Spróbuj ponownie.",
  googleFailed: "Nie udało się zalogować przez Google. Spróbuj ponownie.",
};

// Map SDK errors to short Polish messages; never echo the error body, the
// password or a token back to the page.
export function authErrorMessage(error) {
  const code = String(error?.code ?? error?.error_code ?? "");
  const status = Number(error?.status ?? 0);
  const message = String(error?.message ?? "").toLowerCase();
  if (code === "invalid_credentials" || message.includes("invalid login credentials")) {
    return AUTH_MESSAGES.invalidCredentials;
  }
  if (code === "email_not_confirmed" || message.includes("email not confirmed")) {
    return AUTH_MESSAGES.unconfirmed;
  }
  if (code.includes("rate_limit") || status === 429) return AUTH_MESSAGES.rateLimit;
  if (status >= 500 || message.includes("fetch")) return AUTH_MESSAGES.network;
  return AUTH_MESSAGES.generic;
}

export async function mountAuthPage({
  document,
  pageUrl,
  sdk,
  storage,
  fetchImpl,
  location,
  history,
  now = Date.now,
}) {
  const get = (id) => document.getElementById(id) ?? null;
  const root = get("auth-root");
  const status = get("auth-status");
  const form = get("signin-form");
  const emailInput = get("signin-email");
  const passwordInput = get("signin-password");
  const submit = get("signin-submit");
  const formError = get("signin-error");
  const googleButton = get("google-signin");
  const sessionView = get("session-view");
  const sessionEmail = get("session-email");
  const signOutButton = get("signout-button");

  const setStatus = (message, state) => {
    if (status) status.textContent = message;
    if (root) root.dataset.state = state;
  };
  const setError = (message) => {
    if (formError) formError.textContent = message;
  };
  const setHidden = (node, hidden) => {
    if (node) node.hidden = hidden;
  };
  const setDisabled = (node, disabled) => {
    if (node) node.disabled = disabled;
  };
  const showSignedIn = (session) => {
    setHidden(form, true);
    setHidden(sessionView, false);
    if (sessionEmail) sessionEmail.textContent = session?.user?.email || session?.user?.id || "";
    setStatus(AUTH_MESSAGES.signedIn, "signed-in");
  };
  const showSignedOut = (message) => {
    setHidden(sessionView, true);
    setHidden(form, false);
    setStatus(message, "signed-out");
  };

  setStatus(AUTH_MESSAGES.loading, "loading");

  let config = null;
  try {
    const response = await fetchImpl(new URL("config.json", pageUrl).href, {
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    });
    if (response?.ok) config = parseAuthConfig(await response.json());
  } catch {
    config = null;
  }
  if (!config) {
    setStatus(AUTH_MESSAGES.unconfigured, "unconfigured");
    return null;
  }

  let client;
  try {
    client = createProductAuthClient({ sdk, config, storage, fetchImpl });
  } catch {
    setStatus(AUTH_MESSAGES.unconfigured, "unconfigured");
    return null;
  }

  let busy = false;

  form?.addEventListener?.("submit", async (event) => {
    event?.preventDefault?.();
    if (busy) return;
    setError("");
    const email = String(emailInput?.value ?? "").trim();
    const password = String(passwordInput?.value ?? "");
    // Drop the password from the DOM as soon as it has been read.
    if (passwordInput) passwordInput.value = "";
    if (!email || !password) {
      setError(AUTH_MESSAGES.missing);
      return;
    }
    busy = true;
    setDisabled(submit, true);
    try {
      const { data, error } = await client.auth.signInWithPassword({ email, password });
      if (error || !data?.session) {
        setError(authErrorMessage(error));
        return;
      }
      showSignedIn(data.session);
    } catch {
      setError(AUTH_MESSAGES.generic);
    } finally {
      busy = false;
      setDisabled(submit, false);
    }
  });

  googleButton?.addEventListener?.("click", async () => {
    if (busy) return;
    busy = true;
    setError("");
    setDisabled(googleButton, true);
    try {
      // The redirect target must be an exact allowed URL in Supabase Auth
      // (URL Configuration); it is the canonical /auth/ page, never the
      // current URL with an OAuth code still in it.
      const redirectTo = new URL(".", pageUrl).href;
      // skipBrowserRedirect keeps the SDK out of the navigation so this page
      // controls it (and tests can observe the URL without a browser).
      const { data, error } = await client.auth.signInWithOAuth({
        provider: "google",
        options: { redirectTo, skipBrowserRedirect: true },
      });
      if (error || !data?.url) {
        setError(AUTH_MESSAGES.googleFailed);
        return;
      }
      location?.assign?.(data.url);
    } catch {
      setError(AUTH_MESSAGES.googleFailed);
    } finally {
      busy = false;
      setDisabled(googleButton, false);
    }
  });

  signOutButton?.addEventListener?.("click", async () => {
    if (busy) return;
    busy = true;
    setDisabled(signOutButton, true);
    try {
      await signOutProduct(client, storage);
      setError("");
      showSignedOut(AUTH_MESSAGES.signedOutSuccess);
    } finally {
      busy = false;
      setDisabled(signOutButton, false);
    }
  });

  // Complete an OAuth redirect before reading the stored session. The code is
  // single-use, so the URL is cleaned immediately whether it succeeded or not.
  const callback = parseOAuthCallback(pageUrl);
  if (callback) {
    if (callback.kind === "code") {
      try {
        const { error } = await client.auth.exchangeCodeForSession(callback.code);
        if (error) setError(authErrorMessage(error));
      } catch {
        setError(AUTH_MESSAGES.generic);
      }
    } else if (callback.kind === "invalid") {
      setError(AUTH_MESSAGES.googleInvalid);
    } else if (callback.error === "access_denied") {
      setError(AUTH_MESSAGES.googleDenied);
    } else {
      setError(AUTH_MESSAGES.googleFailed);
    }
    try {
      const clean = new URL(pageUrl.href ?? pageUrl);
      clean.search = "";
      clean.hash = "";
      history?.replaceState?.(null, "", clean.href);
    } catch {
      // A failed URL cleanup only leaves a spent code visible; the session
      // state itself is unaffected.
    }
  }

  try {
    const { session } = await ensureProductSession(client, { storage, now });
    if (session) showSignedIn(session);
    else showSignedOut(AUTH_MESSAGES.signedOut);
  } catch {
    showSignedOut(AUTH_MESSAGES.signedOut);
  }
  return client;
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  mountAuthPage({
    document,
    pageUrl: new URL(window.location.href),
    sdk: window.supabase,
    storage: window.localStorage,
    fetchImpl: window.fetch.bind(window),
    location: window.location,
    history: window.history,
  }).catch(() => {});
}
