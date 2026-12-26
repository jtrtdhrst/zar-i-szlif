import { readProductSession } from "../public/auth/session.js";

// Optional per-user Google Calendar/Tasks integration in Product Web.
// The browser uses the existing Supabase session only; Google tokens never
// reach this module, localStorage or rendered HTML. OAuth is incremental and
// starts only when the user explicitly presses "Połącz z Google".
export const GOOGLE_INTEGRATION_API = "https://mcp.zariszlif.pl/api/integrations/google";
export const GOOGLE_INTEGRATION_CALLBACK_PATH = "/integrations/google/callback/";
export const GOOGLE_INTEGRATION_LOGIN_PATH = "/panel-login/";
export const DEFAULT_GOOGLE_TIME_ZONE = "Europe/Warsaw";

export class GoogleIntegrationApiError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "GoogleIntegrationApiError";
    this.status = Number(options.status || 0);
    this.code = String(options.code || "google_integration_error");
    this.retryable = Boolean(options.retryable);
  }
}

export function escapeGoogleHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function browserTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || DEFAULT_GOOGLE_TIME_ZONE;
  } catch {
    return DEFAULT_GOOGLE_TIME_ZONE;
  }
}

export function isGoogleAuthorizationUrl(value) {
  if (typeof value !== "string" || value === "") return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.hostname !== "accounts.google.com" ||
    url.pathname !== "/o/oauth2/v2/auth"
  ) {
    return false;
  }
  return Boolean(
    url.searchParams.get("client_id") &&
    url.searchParams.get("state") &&
    url.searchParams.get("code_challenge")
  );
}

export function createGoogleIdempotencyKey(prefix = "google", now = Date.now(), random = "") {
  const entropy = random || (globalThis.crypto?.getRandomValues
    ? Array.from(globalThis.crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, "0")).join("")
    : Math.random().toString(36).slice(2));
  const key = `web.${prefix}.${now.toString(36)}.${entropy}`.replace(/[^A-Za-z0-9._:-]/g, "");
  return key.length >= 8 ? key.slice(0, 128) : `web.${prefix}.${now.toString(36)}.00000000`;
}

export function mapGoogleApiError(status, payload) {
  const code = String(payload?.error || "");
  if (status === 401 || code === "invalid_token") {
    return new GoogleIntegrationApiError("Sesja Supabase wygasła. Zaloguj się ponownie w panelu.", {
      status,
      code: "unauthorized",
    });
  }
  if (code === "google_integration_unavailable") {
    return new GoogleIntegrationApiError("Integracja Google nie jest skonfigurowana.", { status, code });
  }
  if (code === "google_not_connected") {
    return new GoogleIntegrationApiError("Połącz konto Google, aby tworzyć wpisy.", { status, code });
  }
  if (code === "google_reconnect_required" || code === "google_consent_required") {
    return new GoogleIntegrationApiError("Połączenie Google wygasło lub wymaga ponownego dostępu. Połącz ponownie.", {
      status,
      code: "google_reconnect_required",
    });
  }
  if (code === "google_write_in_progress") {
    return new GoogleIntegrationApiError("Poprzednie zapytanie do Google jeszcze się kończy. Spróbuj ponownie za chwilę.", {
      status,
      code,
      retryable: true,
    });
  }
  if (code === "idempotency_conflict") {
    return new GoogleIntegrationApiError("Ten klucz ponowienia został już użyty dla innych danych.", { status, code });
  }
  if (code === "google_permission_denied") {
    return new GoogleIntegrationApiError("Google odmówił dostępu do utworzonego kalendarza lub listy zadań. Połącz ponownie.", {
      status,
      code,
    });
  }
  if (code === "google_upstream_error" || status >= 500 || status === 429) {
    return new GoogleIntegrationApiError("Google jest chwilowo niedostępny. Spróbuj ponownie.", {
      status,
      code: "google_upstream_error",
      retryable: payload?.retryable !== false,
    });
  }
  if (status === 400) {
    return new GoogleIntegrationApiError("Dane wpisu są nieprawidłowe. Sprawdź tytuł i daty.", {
      status,
      code: "invalid_request",
    });
  }
  return new GoogleIntegrationApiError("Nie udało się wykonać operacji Google. Spróbuj ponownie.", {
    status,
    code: "google_integration_error",
  });
}

function normalizeStatus(payload) {
  if (!payload || typeof payload !== "object") {
    throw new GoogleIntegrationApiError("Usługa integracji zwróciła nieprawidłową odpowiedź.", {
      code: "invalid_response",
    });
  }
  const allowed = new Set(["unavailable", "disconnected", "connected", "action_needed", "needs_reconnect"]);
  return {
    configured: payload.configured !== false,
    connected: Boolean(payload.connected),
    status: allowed.has(payload.status) ? payload.status : "disconnected",
    googleEmail: payload.googleEmail == null ? null : String(payload.googleEmail),
    timeZone: payload.timeZone == null ? null : String(payload.timeZone),
    calendarReady: Boolean(payload.calendarReady),
    taskListReady: Boolean(payload.taskListReady),
  };
}

export function createGoogleIntegrationClient(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const storage = options.storage || globalThis.localStorage;
  const baseUrl = String(options.baseUrl || GOOGLE_INTEGRATION_API).replace(/\/+$/, "");
  const now = options.now || Date.now;

  const request = async (method, suffix = "", body) => {
    const session = readProductSession(storage, now());
    if (!session) {
      throw new GoogleIntegrationApiError("Brak sesji Supabase. Zaloguj się w panelu.", {
        code: "auth_missing",
      });
    }
    if (session.expired) {
      throw new GoogleIntegrationApiError("Sesja Supabase wygasła. Zaloguj się ponownie w panelu.", {
        code: "auth_expired",
      });
    }
    let response;
    try {
      response = await fetchImpl(`${baseUrl}${suffix}`, {
        method,
        cache: "no-store",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${session.accessToken}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new GoogleIntegrationApiError("Nie udało się połączyć z usługą Google. Sprawdź połączenie i spróbuj ponownie.", {
        code: "network_error",
        retryable: true,
      });
    }
    const text = await response.text();
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
    }
    if (!response.ok) throw mapGoogleApiError(response.status, payload);
    return payload;
  };

  return {
    async status() {
      return normalizeStatus(await request("GET", "/status"));
    },
    async start({ timeZone = browserTimeZone() } = {}) {
      const payload = await request("POST", "/connect", { timeZone });
      if (!payload || !isGoogleAuthorizationUrl(payload.authorizationUrl)) {
        throw new GoogleIntegrationApiError("Usługa zwróciła nieprawidłowy adres zgody Google.", {
          code: "invalid_response",
        });
      }
      return payload;
    },
    async complete({ code, state }) {
      return normalizeStatus(
        await request("POST", "/complete", {
          code: String(code || ""),
          state: String(state || ""),
        }),
      );
    },
    async disconnect() {
      await request("POST", "/disconnect", {});
      return normalizeStatus({
        configured: true,
        connected: false,
        status: "disconnected",
        googleEmail: null,
        timeZone: null,
        calendarReady: false,
        taskListReady: false,
      });
    },
    async createEvent(input) {
      const payload = await request("POST", "/calendar/events", input);
      if (!payload?.event?.id) {
        throw new GoogleIntegrationApiError("Usługa Google zwróciła nieprawidłowe zdarzenie.", {
          code: "invalid_response",
        });
      }
      return payload;
    },
    async createTask(input) {
      const payload = await request("POST", "/tasks", input);
      if (!payload?.task?.id) {
        throw new GoogleIntegrationApiError("Usługa Google zwróciła nieprawidłowe zadanie.", {
          code: "invalid_response",
        });
      }
      return payload;
    },
  };
}

function toIsoDateTime(value) {
  if (!value) return "";
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? "" : parsed.toISOString();
}

export function buildCalendarEventPayload(fields, idempotencyKey, timeZone = browserTimeZone()) {
  return {
    title: String(fields?.title ?? "").trim(),
    description: String(fields?.description ?? "").trim() || null,
    location: String(fields?.location ?? "").trim() || null,
    start: toIsoDateTime(fields?.start),
    end: toIsoDateTime(fields?.end),
    timeZone,
    idempotencyKey,
  };
}

export function buildGoogleTaskPayload(fields, idempotencyKey) {
  const due = String(fields?.due ?? "").trim();
  return {
    title: String(fields?.title ?? "").trim(),
    notes: String(fields?.notes ?? "").trim() || null,
    due: due ? toIsoDateTime(due) : null,
    idempotencyKey,
  };
}

const googlePanelState = {
  sessionKey: "",
  loaded: false,
  busy: false,
  status: null,
  error: "",
  message: "",
  event: { title: "", start: "", end: "", location: "", description: "" },
  task: { title: "", due: "", notes: "" },
  eventKey: "",
  eventSignature: "",
  taskKey: "",
  taskSignature: "",
};

let activeGooglePanel = null;

function currentGoogleSession() {
  return readProductSession(globalThis.localStorage);
}

function resetGooglePanelForSession() {
  const session = currentGoogleSession();
  const key = session ? `${session.userId}|${session.email}|${session.expiresAt || ""}` : "";
  if (googlePanelState.sessionKey === key) return;
  googlePanelState.sessionKey = key;
  googlePanelState.loaded = false;
  googlePanelState.busy = false;
  googlePanelState.status = null;
  googlePanelState.error = "";
  googlePanelState.message = "";
  googlePanelState.eventKey = "";
  googlePanelState.eventSignature = "";
  googlePanelState.taskKey = "";
  googlePanelState.taskSignature = "";
}

function statusLabel(status) {
  if (!status || status.status === "disconnected") return "Nie połączono";
  if (status.status === "connected") return "Połączono z Google";
  if (status.status === "needs_reconnect") return "Wymagane ponowne połączenie";
  if (status.status === "action_needed") return "Połączenie wymaga uzupełnienia";
  return "Integracja niedostępna";
}

function renderGooglePanel() {
  const session = currentGoogleSession();
  const sessionOk = Boolean(session && !session.expired);
  const disabled = googlePanelState.busy ? " disabled" : "";
  const status = googlePanelState.status;
  const connected = Boolean(status?.connected && status.status === "connected");
  const needsConsent = !status || status.status === "disconnected" || status.status === "needs_reconnect" || status.status === "action_needed";
  const unavailable = !sessionOk || status?.configured === false || status?.status === "unavailable";

  const connectButton = sessionOk && needsConsent && !unavailable
    ? `<button type="button" class="pt-button" data-gi-action="connect"${disabled}>Połącz z Google</button>`
    : "";
  const disconnectButton = sessionOk && status?.connected && !unavailable
    ? `<button type="button" class="pt-button secondary" data-gi-action="disconnect"${disabled}>Odłącz</button>`
    : "";
  const refreshButton = sessionOk && status
    ? `<button type="button" class="pt-button secondary" data-gi-action="refresh"${disabled}>Odśwież</button>`
    : "";

  const eventForm = connected
    ? `<form class="gi-form" data-gi-form="event">
        <h3>Nowe zdarzenie w Google Calendar</h3>
        <label><span>Tytuł</span><input data-gi-field="event.title" value="${escapeGoogleHtml(googlePanelState.event.title)}" maxlength="200" required${disabled}/></label>
        <div class="gi-row">
          <label><span>Początek</span><input type="datetime-local" data-gi-field="event.start" value="${escapeGoogleHtml(googlePanelState.event.start)}" required${disabled}/></label>
          <label><span>Koniec</span><input type="datetime-local" data-gi-field="event.end" value="${escapeGoogleHtml(googlePanelState.event.end)}" required${disabled}/></label>
        </div>
        <label><span>Miejsce (opcjonalnie)</span><input data-gi-field="event.location" value="${escapeGoogleHtml(googlePanelState.event.location)}" maxlength="300"${disabled}/></label>
        <label><span>Opis (opcjonalnie)</span><textarea data-gi-field="event.description" maxlength="4000"${disabled}>${escapeGoogleHtml(googlePanelState.event.description)}</textarea></label>
        <button type="submit" class="pt-button"${disabled}>${googlePanelState.eventKey ? "Ponów zapis zdarzenia" : "Dodaj do Google Calendar"}</button>
      </form>`
    : "";
  const taskForm = connected
    ? `<form class="gi-form" data-gi-form="task">
        <h3>Nowe zadanie w Google Tasks</h3>
        <label><span>Tytuł</span><input data-gi-field="task.title" value="${escapeGoogleHtml(googlePanelState.task.title)}" maxlength="200" required${disabled}/></label>
        <label><span>Termin (opcjonalnie)</span><input type="datetime-local" data-gi-field="task.due" value="${escapeGoogleHtml(googlePanelState.task.due)}"${disabled}/></label>
        <label><span>Notatki (opcjonalnie)</span><textarea data-gi-field="task.notes" maxlength="4000"${disabled}>${escapeGoogleHtml(googlePanelState.task.notes)}</textarea></label>
        <button type="submit" class="pt-button"${disabled}>${googlePanelState.taskKey ? "Ponów zapis zadania" : "Dodaj do Google Tasks"}</button>
      </form>`
    : "";

  let body = "";
  if (!sessionOk) {
    body = `<p class="pt-session is-off">Zaloguj się, aby opcjonalnie połączyć Google Calendar i Google Tasks. <a href="${GOOGLE_INTEGRATION_LOGIN_PATH}">Zaloguj się</a></p>`;
  } else if (unavailable) {
    body = `<p class="pt-session is-off">${googlePanelState.busy || !googlePanelState.loaded ? "Sprawdzam integrację Google…" : "Integracja Google Calendar i Google Tasks nie jest skonfigurowana."}</p>`;
  } else if (!status) {
    body = `<p class="pt-session">Sprawdzam status integracji Google…</p>`;
  } else {
    body = `<p class="pt-session ${connected ? "is-ok" : "is-off"}">${escapeGoogleHtml(statusLabel(status))}${status.googleEmail ? ` · ${escapeGoogleHtml(status.googleEmail)}` : ""}${status.timeZone ? ` · ${escapeGoogleHtml(status.timeZone)}` : ""}</p>
      ${connected ? "" : `<p class="gi-note">Połączenie jest opcjonalne. Poprosimy Google tylko o utworzenie osobnego kalendarza i listy zadań „Żar i Szlif” — bez dostępu do całego Kalendarza i bez wpływu na logowanie.</p>`}
      <div class="gi-actions">${connectButton}${disconnectButton}${refreshButton}</div>`;
  }

  const panel = `<section class="dashboard-card gi-card" aria-labelledby="google-integration-title">
    <div class="todo-heading"><div><p class="dashboard-kicker">Integracje</p><h2 id="google-integration-title">Google Calendar i Tasks</h2></div></div>
    ${googlePanelState.message ? `<p class="gi-success" role="status">${escapeGoogleHtml(googlePanelState.message)}</p>` : ""}
    ${googlePanelState.error ? `<div class="pt-error" role="alert"><span>${escapeGoogleHtml(googlePanelState.error)}</span><button type="button" class="pt-button secondary" data-gi-action="refresh"${disabled}>Odśwież</button></div>` : ""}
    ${body}
    ${connected ? `<p class="gi-note">Zdarzenia trafiają do kalendarza „Żar i Szlif”, a zadania do listy „Żar i Szlif” na Twoim koncie Google. Odłączenie cofa dostęp i nie usuwa wpisów w Google.</p>${eventForm}${taskForm}` : ""}
  </section>`;
  if (activeGooglePanel && activeGooglePanel.isConnected) activeGooglePanel.innerHTML = panel;
}

async function refreshStatus() {
  resetGooglePanelForSession();
  const session = currentGoogleSession();
  if (!session || session.expired) {
    googlePanelState.status = null;
    googlePanelState.busy = false;
    googlePanelState.loaded = true;
    renderGooglePanel();
    return;
  }
  googlePanelState.busy = true;
  googlePanelState.error = "";
  renderGooglePanel();
  try {
    googlePanelState.status = await createGoogleIntegrationClient().status();
  } catch (error) {
    googlePanelState.status = null;
    googlePanelState.error = error instanceof GoogleIntegrationApiError ? error.message : "Nie udało się sprawdzić integracji Google.";
  } finally {
    googlePanelState.busy = false;
    googlePanelState.loaded = true;
    renderGooglePanel();
  }
}

async function connectGoogle() {
  googlePanelState.busy = true;
  googlePanelState.error = "";
  googlePanelState.message = "";
  renderGooglePanel();
  try {
    const started = await createGoogleIntegrationClient().start({ timeZone: browserTimeZone() });
    globalThis.location?.assign?.(started.authorizationUrl);
  } catch (error) {
    googlePanelState.error = error instanceof GoogleIntegrationApiError ? error.message : "Nie udało się rozpocząć połączenia z Google.";
    googlePanelState.busy = false;
    renderGooglePanel();
  }
}

async function disconnectGoogle() {
  googlePanelState.busy = true;
  googlePanelState.error = "";
  googlePanelState.message = "";
  renderGooglePanel();
  try {
    googlePanelState.status = await createGoogleIntegrationClient().disconnect();
    googlePanelState.message = "Odłączono Google. Dostęp został cofnięty, a wpisy w Google pozostały na swoim miejscu.";
    googlePanelState.eventKey = "";
    googlePanelState.eventSignature = "";
    googlePanelState.taskKey = "";
    googlePanelState.taskSignature = "";
  } catch (error) {
    googlePanelState.error = error instanceof GoogleIntegrationApiError ? error.message : "Nie udało się odłączyć Google.";
  } finally {
    googlePanelState.busy = false;
    renderGooglePanel();
  }
}

async function submitEvent() {
  const timeZone = browserTimeZone();
  const signature = JSON.stringify({ ...googlePanelState.event, timeZone });
  if (!googlePanelState.eventKey || googlePanelState.eventSignature !== signature) {
    googlePanelState.eventKey = createGoogleIdempotencyKey("google.event");
    googlePanelState.eventSignature = signature;
  }
  const payload = buildCalendarEventPayload(googlePanelState.event, googlePanelState.eventKey, timeZone);
  googlePanelState.busy = true;
  googlePanelState.error = "";
  googlePanelState.message = "";
  renderGooglePanel();
  try {
    const result = await createGoogleIntegrationClient().createEvent(payload);
    googlePanelState.event = { title: "", start: "", end: "", location: "", description: "" };
    googlePanelState.eventKey = "";
    googlePanelState.eventSignature = "";
    googlePanelState.message = `Dodano zdarzenie „${result.event.title}” do Google Calendar.`;
  } catch (error) {
    if (error instanceof GoogleIntegrationApiError && error.code === "google_reconnect_required") {
      googlePanelState.status = null;
      googlePanelState.error = error.message;
    } else {
      googlePanelState.error = error instanceof GoogleIntegrationApiError ? error.message : "Nie udało się dodać zdarzenia do Google Calendar.";
    }
  } finally {
    googlePanelState.busy = false;
    renderGooglePanel();
  }
}

async function submitTask() {
  const signature = JSON.stringify(googlePanelState.task);
  if (!googlePanelState.taskKey || googlePanelState.taskSignature !== signature) {
    googlePanelState.taskKey = createGoogleIdempotencyKey("google.task");
    googlePanelState.taskSignature = signature;
  }
  const payload = buildGoogleTaskPayload(googlePanelState.task, googlePanelState.taskKey);
  googlePanelState.busy = true;
  googlePanelState.error = "";
  googlePanelState.message = "";
  renderGooglePanel();
  try {
    const result = await createGoogleIntegrationClient().createTask(payload);
    googlePanelState.task = { title: "", due: "", notes: "" };
    googlePanelState.taskKey = "";
    googlePanelState.taskSignature = "";
    googlePanelState.message = `Dodano zadanie „${result.task.title}” do Google Tasks.`;
  } catch (error) {
    if (error instanceof GoogleIntegrationApiError && error.code === "google_reconnect_required") {
      googlePanelState.status = null;
      googlePanelState.error = error.message;
    } else {
      googlePanelState.error = error instanceof GoogleIntegrationApiError ? error.message : "Nie udało się dodać zadania do Google Tasks.";
    }
  } finally {
    googlePanelState.busy = false;
    renderGooglePanel();
  }
}

const GoogleIntegrationPanel = typeof HTMLElement === "function" ? class extends HTMLElement {
  connectedCallback() {
    activeGooglePanel = this;
    resetGooglePanelForSession();
    this.addEventListener("click", this.onClick);
    this.addEventListener("submit", this.onSubmit);
    this.addEventListener("input", this.onInput);
    this.addEventListener("change", this.onInput);
    renderGooglePanel();
    if (!googlePanelState.loaded && !googlePanelState.busy) void refreshStatus();
  }

  disconnectedCallback() {
    this.removeEventListener("click", this.onClick);
    this.removeEventListener("submit", this.onSubmit);
    this.removeEventListener("input", this.onInput);
    this.removeEventListener("change", this.onInput);
    if (activeGooglePanel === this) activeGooglePanel = null;
  }

  onClick = (event) => {
    const control = event.target.closest("[data-gi-action]");
    if (!control) return;
    const action = control.dataset.giAction;
    if (action === "refresh") void refreshStatus();
    if (action === "connect") void connectGoogle();
    if (action === "disconnect") void disconnectGoogle();
  };

  onSubmit = (event) => {
    const form = event.target.closest("[data-gi-form]");
    if (!form) return;
    event.preventDefault();
    if (googlePanelState.busy) return;
    if (form.dataset.giForm === "event") void submitEvent();
    if (form.dataset.giForm === "task") void submitTask();
  };

  onInput = (event) => {
    const field = event.target.dataset?.giField;
    if (!field) return;
    const [group, name] = field.split(".");
    if (!googlePanelState[group] || !(name in googlePanelState[group])) return;
    googlePanelState[group][name] = event.target.value;
  };
} : null;

if (GoogleIntegrationPanel && typeof customElements !== "undefined") {
  customElements.define("google-integration-panel", GoogleIntegrationPanel);
}
