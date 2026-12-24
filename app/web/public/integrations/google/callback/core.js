// DOM-free completion rules for the optional Google integration callback.
// The page has no Google credentials and stores none: it only forwards the
// one-time authorization code and encrypted state to the authenticated API.
import { readProductSession } from "../../../auth/session.js";

export const GOOGLE_CALLBACK_API = "https://mcp.zariszlif.pl/api/integrations/google";
const CODE_PATTERN = /^[A-Za-z0-9._~+/=-]{8,2048}$/;
const STATE_PATTERN = /^[A-Za-z0-9_.-]{20,16384}$/;

export function parseGoogleCallback(pageUrl) {
  let url;
  try {
    url = pageUrl instanceof URL ? pageUrl : new URL(String(pageUrl));
  } catch {
    return null;
  }
  const error = url.searchParams.get("error");
  if (error) return { kind: "error", error: error.slice(0, 64) };
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code && !state) return null;
  if (!code || !state || !CODE_PATTERN.test(code) || !STATE_PATTERN.test(state)) {
    return { kind: "invalid" };
  }
  return { kind: "code", code, state };
}

export function callbackCleanUrl(pageUrl) {
  try {
    const url = new URL(String(pageUrl));
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return "/";
  }
}

export function callbackMessage(parsed) {
  if (!parsed) return "Brak parametrów powrotu z Google.";
  if (parsed.kind === "error") {
    return parsed.error === "access_denied"
      ? "Połączenie z Google zostało anulowane. Aplikacja działa bez zmian."
      : "Google nie ukończył połączenia. Spróbuj ponownie z panelu.";
  }
  if (parsed.kind === "invalid") return "Nieprawidłowy powrót z Google. Spróbuj ponownie z panelu.";
  return "Kończę łączenie z Google…";
}

export async function completeGoogleCallback({
  pageUrl,
  storage,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  apiBase = GOOGLE_CALLBACK_API,
}) {
  const parsed = parseGoogleCallback(pageUrl);
  if (!parsed || parsed.kind !== "code") {
    return {
      ok: false,
      code: parsed?.kind === "error" ? "denied" : "invalid_callback",
      message: callbackMessage(parsed),
    };
  }
  const session = readProductSession(storage, now());
  if (!session) {
    return {
      ok: false,
      code: "auth_missing",
      message: "Brak sesji Supabase. Zaloguj się i rozpocznij połączenie ponownie z panelu.",
    };
  }
  if (session.expired) {
    return {
      ok: false,
      code: "auth_expired",
      message: "Sesja Supabase wygasła. Zaloguj się i rozpocznij połączenie ponownie z panelu.",
    };
  }
  let response;
  try {
    response = await fetchImpl(`${String(apiBase).replace(/\/+$/, "")}/complete`, {
      method: "POST",
      cache: "no-store",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${session.accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ code: parsed.code, state: parsed.state }),
    });
  } catch {
    return {
      ok: false,
      code: "network_error",
      message: "Nie udało się połączyć z usługą. Sprawdź połączenie i spróbuj ponownie z panelu.",
    };
  }
  if (response.ok) return { ok: true };
  if (response.status === 401) {
    return {
      ok: false,
      code: "auth_expired",
      message: "Sesja Supabase wygasła. Zaloguj się i rozpocznij połączenie ponownie z panelu.",
    };
  }
  if (response.status === 409) {
    return {
      ok: false,
      code: "google_reconnect_required",
      message: "Nie udało się dokończyć połączenia z Google. Spróbuj ponownie z panelu.",
    };
  }
  if (response.status === 400) {
    return {
      ok: false,
      code: "invalid_request",
      message: "Kod połączenia z Google wygasł lub jest nieprawidłowy. Spróbuj ponownie z panelu.",
    };
  }
  return {
    ok: false,
    code: "google_upstream_error",
    message: "Usługa Google jest chwilowo niedostępna. Spróbuj ponownie z panelu.",
  };
}
