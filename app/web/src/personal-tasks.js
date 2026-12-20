// Personal tasks in Product Web: the same owner-scoped /api/tasks service used by
// the product MCP. The browser brings the existing Supabase session; this module
// never creates a second account system and never uploads a local draft silently.
export const PERSONAL_TASKS_API = "https://mcp.zariszlif.pl/api/tasks";
export const LOCAL_DRAFT_KEY = "kompas-zbiorek-draft-v1";
export const IMPORT_LINKS_KEY = "kompas-personal-task-imports-v1";
export const PRODUCT_SUPABASE_PROJECT_REF = "r2gnunvpkqwmuew1tupbf7lx";
export const SUPABASE_SESSION_KEY = `sb-${PRODUCT_SUPABASE_PROJECT_REF}-auth-token`;
export const TASK_STATUSES = ["open", "in_progress", "done", "archived"];

export class TaskApiError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "TaskApiError";
    this.status = Number(options.status || 0);
    this.code = String(options.code || "task_api_error");
    this.retryable = Boolean(options.retryable);
    this.currentVersion = options.currentVersion == null ? null : Number(options.currentVersion);
  }
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Supabase JS stores the session under sb-<project-ref>-auth-token. Read only the
// Product project's key: a Google token or another Supabase project's session is
// not a product session for the fixed /api/tasks endpoint.
export function readSupabaseSession(storage, now = Date.now()) {
  if (!storage || typeof storage.getItem !== "function") return null;
  let parsed;
  try {
    parsed = JSON.parse(storage.getItem(SUPABASE_SESSION_KEY));
  } catch {
    return null;
  }
  const session = Array.isArray(parsed)
    ? { access_token: parsed[0], expires_at: parsed[2], user: parsed[3] }
    : parsed?.currentSession || parsed;
  const accessToken = typeof session?.access_token === "string" ? session.access_token : "";
  if (!accessToken) return null;
  const expiresAt = Number(session.expires_at || 0);
  return {
    accessToken,
    expiresAt,
    expired: expiresAt > 0 && expiresAt * 1000 <= now,
    userId: String(session.user?.id || ""),
    email: String(session.user?.email || ""),
    storageKey: SUPABASE_SESSION_KEY,
  };
}

export function sessionKey(session) {
  if (!session) return "";
  return `${session.userId}|${session.email}|${session.expiresAt}`;
}

export function sessionLabel(session) {
  if (!session) return "Brak sesji Supabase. Zaloguj się w panelu, aby korzystać z zadań w koncie.";
  if (session.expired) return "Sesja Supabase wygasła. Zaloguj się ponownie w panelu.";
  return `Zalogowano jako ${session.email || session.userId || "użytkownik"}`;
}

export function createIdempotencyKey(prefix = "task", now = Date.now(), random = "") {
  const entropy = random || (globalThis.crypto?.getRandomValues
    ? Array.from(globalThis.crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, "0")).join("")
    : Math.random().toString(36).slice(2));
  const key = `web.${prefix}.${now.toString(36)}.${entropy}`.replace(/[^A-Za-z0-9._:-]/g, "");
  return key.length >= 8 ? key.slice(0, 128) : `web.${prefix}.${now.toString(36)}.00000000`;
}

function mapTask(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !raw.id) {
    throw new TaskApiError("Usługa zadań zwróciła nieprawidłową odpowiedź.", { code: "invalid_response" });
  }
  const version = Number(raw.version);
  if (!Number.isInteger(version) || version < 1) {
    throw new TaskApiError("Usługa zadań zwróciła nieprawidłową wersję zadania.", { code: "invalid_response" });
  }
  return {
    id: raw.id,
    title: String(raw.title ?? ""),
    description: raw.description == null ? null : String(raw.description),
    status: TASK_STATUSES.includes(raw.status) ? raw.status : "open",
    dueAt: raw.due_at == null ? null : String(raw.due_at),
    version,
    createdAt: String(raw.created_at ?? ""),
    updatedAt: String(raw.updated_at ?? ""),
    archivedAt: raw.archived_at == null ? null : String(raw.archived_at),
  };
}

function responseError(status, payload) {
  if (status === 401 || status === 403) {
    return new TaskApiError("Sesja Supabase wygasła lub nie ma dostępu do zadań.", {
      status,
      code: "unauthorized",
    });
  }
  if (status === 404) {
    return new TaskApiError("Zadanie nie istnieje w Twoim koncie.", { status, code: "not_found" });
  }
  if (status === 409) {
    return new TaskApiError("Zadanie zmieniło się w innym miejscu. Odśwież i spróbuj ponownie.", {
      status,
      code: "version_conflict",
      currentVersion: Number(payload?.current_version || 0),
    });
  }
  if (status === 400) {
    return new TaskApiError("Dane zadania są nieprawidłowe.", { status, code: "invalid_request" });
  }
  return new TaskApiError("Usługa zadań jest chwilowo niedostępna. Spróbuj ponownie.", {
    status,
    code: "upstream_error",
    retryable: true,
  });
}

export function createTaskClient(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const storage = options.storage || globalThis.localStorage;
  const baseUrl = String(options.baseUrl || PERSONAL_TASKS_API).replace(/\/+$/, "");
  const now = options.now || Date.now;

  const request = async (method, suffix = "", body) => {
    const session = readSupabaseSession(storage, now());
    if (!session) {
      throw new TaskApiError("Brak sesji Supabase. Zaloguj się w panelu.", {
        code: "auth_missing",
      });
    }
    if (session.expired) {
      throw new TaskApiError("Sesja Supabase wygasła. Zaloguj się ponownie w panelu.", {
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
      throw new TaskApiError("Nie udało się połączyć z usługą zadań. Sprawdź połączenie i spróbuj ponownie.", {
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
    if (!response.ok) throw responseError(response.status, payload);
    return payload;
  };

  return {
    async list({ status, limit = 50, offset = 0 } = {}) {
      const url = new URL(baseUrl);
      if (status) url.searchParams.set("status", status);
      url.searchParams.set("limit", String(limit));
      url.searchParams.set("offset", String(offset));
      const payload = await request("GET", `?${url.searchParams.toString()}`);
      if (!payload || !Array.isArray(payload.items)) {
        throw new TaskApiError("Usługa zadań zwróciła nieprawidłową listę.", { code: "invalid_response" });
      }
      return { items: payload.items.map(mapTask), count: Number(payload.count || 0) };
    },
    async create({ title, description, dueAt, idempotencyKey }) {
      const key = String(idempotencyKey || "");
      if (key.length < 8 || key.length > 128) {
        throw new TaskApiError("Utwórz zadanie z kluczem ponowienia (8–128 znaków).", {
          code: "idempotency_key_required",
        });
      }
      const payload = await request("POST", "", {
        title,
        ...(description === undefined ? {} : { description }),
        ...(dueAt === undefined ? {} : { dueAt }),
        idempotencyKey: key,
      });
      return mapTask(payload?.task);
    },
    async update(id, fields) {
      if (!Number.isInteger(fields?.expectedVersion)) {
        throw new TaskApiError("Aktualizacja wymaga wersji zadania.", { code: "expected_version_required" });
      }
      const payload = await request("PATCH", `/${encodeURIComponent(id)}`, fields);
      return mapTask(payload?.task);
    },
    archive(id, expectedVersion) {
      return this.update(id, { action: "archive", expectedVersion });
    },
    reopen(id, expectedVersion) {
      return this.update(id, { action: "reopen", expectedVersion });
    },
  };
}

function hashString(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

// The fingerprint only scopes an import link to one local draft. It is not an
// authorization decision: every server call is still owner-scoped by the API.
export function taskFingerprint(task) {
  const text = String(task?.text || "").trim();
  const people = Array.isArray(task?.people) ? [...task.people].map(String).sort().join(",") : "";
  const activity = String(task?.activityNumber || "");
  return `${hashString(`${text}\u0000${people}\u0000${activity}`)}-${text.length}`;
}

export function readImportLinks(storage) {
  try {
    const parsed = JSON.parse(storage?.getItem(IMPORT_LINKS_KEY) || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeImportLinks(storage, links) {
  storage.setItem(IMPORT_LINKS_KEY, JSON.stringify(links));
}

function importLinkKey(ownerId, fingerprint) {
  return `${ownerId}:${fingerprint}`;
}

// Import links are owner-scoped. A second account in the same browser must not
// see or undo the first account's imported task.
export function importLinksForOwner(storage, ownerId) {
  const owner = String(ownerId || "");
  if (!owner) return {};
  const links = readImportLinks(storage);
  const scoped = {};
  for (const [key, link] of Object.entries(links)) {
    if (link?.ownerId !== owner || !key.startsWith(`${owner}:`)) continue;
    scoped[key.slice(owner.length + 1)] = link;
  }
  return scoped;
}

export function localDraftTasks(storage) {
  try {
    const draft = JSON.parse(storage?.getItem(LOCAL_DRAFT_KEY) || "null");
    const tasks = Array.isArray(draft?.tasks) ? draft.tasks : [];
    return tasks
      .map((task, index) => ({ task, index, fingerprint: taskFingerprint(task) }))
      .filter(({ task }) => String(task?.text || "").trim());
  } catch {
    return [];
  }
}

export async function importDraftTask({ storage, client, task, ownerId }) {
  const owner = String(ownerId || "");
  if (!owner) throw new TaskApiError("Brak tożsamości użytkownika dla importu szkicu.", { code: "auth_missing" });
  const fingerprint = taskFingerprint(task);
  const key = importLinkKey(owner, fingerprint);
  const links = readImportLinks(storage);
  if (links[key]) return { imported: false, link: links[key] };
  const created = await client.create({
    title: String(task.text || "").trim(),
    idempotencyKey: `import.${owner}.${fingerprint}`,
  });
  links[key] = {
    ownerId: owner,
    taskId: created.id,
    version: created.version,
    title: created.title,
    importedAt: new Date().toISOString(),
  };
  writeImportLinks(storage, links);
  return { imported: true, link: links[key], task: created };
}

export async function undoDraftImport({ storage, client, fingerprint, ownerId }) {
  const owner = String(ownerId || "");
  if (!owner) throw new TaskApiError("Brak tożsamości użytkownika dla wycofania importu.", { code: "auth_missing" });
  const key = importLinkKey(owner, fingerprint);
  const links = readImportLinks(storage);
  const link = links[key];
  if (!link || link.ownerId !== owner) return null;
  let archived;
  for (let attempt = 0; ; attempt += 1) {
    try {
      archived = await client.archive(link.taskId, link.version);
      break;
    } catch (error) {
      if (error?.code === "version_conflict" && Number(error.currentVersion) > 0 && attempt === 0) {
        link.version = Number(error.currentVersion);
        writeImportLinks(storage, links);
        continue;
      }
      if (error?.code === "not_found") {
        delete links[key];
        writeImportLinks(storage, links);
      }
      throw error;
    }
  }
  delete links[key];
  writeImportLinks(storage, links);
  return archived;
}

const STATUS_LABELS = {
  open: "Do zrobienia",
  in_progress: "W trakcie",
  done: "Ukończone",
  archived: "Zarchiwizowane",
};

export function renderTaskRow(task, options = {}) {
  const disabled = options.disabled ? " disabled" : "";
  const statusOptions = task.status === "archived"
    ? `<option value="archived" selected>${STATUS_LABELS.archived}</option>`
    : ["open", "in_progress", "done"].map((status) => (
      `<option value="${status}" ${task.status === status ? "selected" : ""}>${STATUS_LABELS[status]}</option>`
    )).join("");
  return `<div class="pt-row" data-pt-task="${escapeHtml(task.id)}">
    <div class="pt-row-main">
      <input data-pt-title="${escapeHtml(task.id)}" value="${escapeHtml(task.title)}" aria-label="Nazwa zadania"${disabled}/>
      <span class="pt-version" title="Wersja zadania">v${task.version}</span>
    </div>
    <div class="pt-row-actions">
      <select data-pt-status="${escapeHtml(task.id)}" aria-label="Status zadania"${disabled}>${statusOptions}</select>
      <button type="button" class="pt-button" data-pt-action="save" data-pt-id="${escapeHtml(task.id)}"${disabled}>Zapisz</button>
      ${task.status === "archived"
        ? `<button type="button" class="pt-button secondary" data-pt-action="reopen" data-pt-id="${escapeHtml(task.id)}"${disabled}>Przywróć</button>`
        : `<button type="button" class="pt-button secondary" data-pt-action="archive" data-pt-id="${escapeHtml(task.id)}"${disabled}>Archiwizuj</button>`}
    </div>
  </div>`;
}

const panelState = {
  sessionKey: "",
  loaded: false,
  busy: false,
  tasks: [],
  error: "",
  createTitle: "",
  createKey: "",
  createKeyTitle: "",
  edits: {},
  showArchived: false,
};

let activePanel = null;

function currentSession() {
  return readSupabaseSession(globalThis.localStorage);
}

function resetForSession() {
  const session = currentSession();
  const key = sessionKey(session);
  if (panelState.sessionKey === key) return;
  panelState.sessionKey = key;
  panelState.loaded = false;
  panelState.busy = false;
  panelState.tasks = [];
  panelState.error = "";
  panelState.createKey = "";
  panelState.createKeyTitle = "";
  panelState.edits = {};
  panelState.showArchived = false;
}

function errorMessage(error) {
  if (error instanceof TaskApiError) return error.message;
  return "Nie udało się wykonać operacji na zadaniach.";
}

function panelHtml() {
  const session = currentSession();
  const sessionOk = Boolean(session && !session.expired);
  const disabled = !sessionOk || panelState.busy;
  const drafts = localDraftTasks(globalThis.localStorage);
  const links = importLinksForOwner(globalThis.localStorage, session?.userId);
  const taskRows = panelState.tasks.length
    ? panelState.tasks.map((task) => renderTaskRow(task, { disabled })).join("")
    : `<p class="context-empty">${sessionOk ? "Brak zadań w koncie." : "Zadania w koncie pojawią się po zalogowaniu."}</p>`;
  const draftRows = drafts.map(({ task, index, fingerprint }) => {
    const link = links[fingerprint];
    return `<div class="pt-draft-row" data-pt-draft="${escapeHtml(fingerprint)}">
      <span class="pt-draft-copy"><b>${escapeHtml(String(task.text || ""))}</b><small>${link ? `W koncie · v${Number(link.version || 0)}` : `Szkic lokalny #${index + 1}`}</small></span>
      ${link
        ? `<button type="button" class="pt-button secondary" data-pt-action="undo-import" data-pt-fingerprint="${escapeHtml(fingerprint)}"${disabled}>Wycofaj import</button>`
        : `<button type="button" class="pt-button" data-pt-action="import" data-pt-fingerprint="${escapeHtml(fingerprint)}"${disabled}>Importuj do konta</button>`}
    </div>`;
  }).join("");
  return `<section class="dashboard-card personal-tasks-card" aria-labelledby="personal-tasks-title">
    <div class="todo-heading"><div><p class="dashboard-kicker">Konto</p><h2 id="personal-tasks-title">Zadania osobiste</h2></div><div class="pt-heading-actions"><button type="button" class="pt-button secondary" data-pt-action="toggle-archived"${panelState.busy ? " disabled" : ""}>${panelState.showArchived ? "Pokaż aktywne" : "Pokaż zarchiwizowane"}</button><button type="button" class="pt-button secondary" data-pt-action="refresh"${panelState.busy ? " disabled" : ""}>Odśwież</button></div></div>
    <p class="pt-session ${sessionOk ? "is-ok" : "is-off"}">${escapeHtml(sessionLabel(session))}</p>
    ${panelState.error ? `<div class="pt-error" role="alert"><span>${escapeHtml(panelState.error)}</span><button type="button" class="pt-button secondary" data-pt-action="refresh">Odśwież</button></div>` : ""}
    <form class="pt-create" data-pt-form="create">
      <label><span class="sr-only">Nowe zadanie osobiste</span><input data-pt-create-title value="${escapeHtml(panelState.createTitle)}" placeholder="Nowe zadanie osobiste"${disabled}/></label>
      <button type="submit" class="pt-button"${disabled}>${panelState.createKey ? "Ponów" : "Dodaj"}</button>
    </form>
    <div class="pt-list">${taskRows}</div>
    ${drafts.length ? `<details class="pt-import"><summary>Szkice lokalne (${drafts.length})</summary><p class="table-note">Import jest jawny i dotyczy jednego zadania. Szkic pozostaje lokalnie; wycofanie importu archiwizuje zadanie w koncie.</p>${draftRows}</details>` : ""}
  </section>`;
}

function renderPanel() {
  if (activePanel && activePanel.isConnected) activePanel.innerHTML = panelHtml();
}

function taskById(id) {
  return panelState.tasks.find((task) => task.id === id) || null;
}

async function refreshPanel() {
  resetForSession();
  const session = currentSession();
  if (!session || session.expired) {
    panelState.tasks = [];
    panelState.error = sessionLabel(session);
    panelState.loaded = true;
    panelState.busy = false;
    renderPanel();
    return;
  }
  panelState.busy = true;
  panelState.error = "";
  renderPanel();
  try {
    const page = await createTaskClient().list(panelState.showArchived ? { status: "archived", limit: 50 } : { limit: 50 });
    panelState.tasks = page.items;
    panelState.edits = {};
  } catch (error) {
    panelState.tasks = [];
    panelState.error = errorMessage(error);
  } finally {
    panelState.busy = false;
    panelState.loaded = true;
    renderPanel();
  }
}

async function createTask() {
  const title = panelState.createTitle.trim();
  if (!title) return;
  if (!panelState.createKey || panelState.createKeyTitle !== title) {
    panelState.createKey = createIdempotencyKey("task");
    panelState.createKeyTitle = title;
  }
  panelState.busy = true;
  panelState.error = "";
  renderPanel();
  try {
    await createTaskClient().create({ title, idempotencyKey: panelState.createKey });
    panelState.createTitle = "";
    panelState.createKey = "";
    panelState.createKeyTitle = "";
    await refreshPanel();
  } catch (error) {
    panelState.error = errorMessage(error);
    panelState.busy = false;
    renderPanel();
  }
}

async function updateTask(id, patch) {
  const task = taskById(id);
  if (!task) return;
  panelState.busy = true;
  panelState.error = "";
  renderPanel();
  try {
    await createTaskClient().update(id, { ...patch, expectedVersion: task.version });
    await refreshPanel();
  } catch (error) {
    panelState.error = error instanceof TaskApiError && error.code === "version_conflict"
      ? `${error.message} Wersja na serwerze: v${error.currentVersion}.`
      : errorMessage(error);
    panelState.busy = false;
    renderPanel();
  }
}

async function archiveTask(id) {
  const task = taskById(id);
  if (!task) return;
  panelState.busy = true;
  panelState.error = "";
  renderPanel();
  try {
    await createTaskClient().archive(id, task.version);
    await refreshPanel();
  } catch (error) {
    panelState.error = errorMessage(error);
    panelState.busy = false;
    renderPanel();
  }
}

async function reopenTask(id) {
  const task = taskById(id);
  if (!task) return;
  panelState.busy = true;
  panelState.error = "";
  renderPanel();
  try {
    await createTaskClient().reopen(id, task.version);
    await refreshPanel();
  } catch (error) {
    panelState.error = errorMessage(error);
    panelState.busy = false;
    renderPanel();
  }
}

async function importTask(fingerprint) {
  const draft = localDraftTasks(globalThis.localStorage).find((item) => item.fingerprint === fingerprint);
  if (!draft) return;
  panelState.busy = true;
  panelState.error = "";
  renderPanel();
  try {
    await importDraftTask({ storage: globalThis.localStorage, client: createTaskClient(), task: draft.task, ownerId: currentSession()?.userId });
    await refreshPanel();
  } catch (error) {
    panelState.error = errorMessage(error);
    panelState.busy = false;
    renderPanel();
  }
}

async function undoImport(fingerprint) {
  panelState.busy = true;
  panelState.error = "";
  renderPanel();
  try {
    await undoDraftImport({ storage: globalThis.localStorage, client: createTaskClient(), fingerprint, ownerId: currentSession()?.userId });
    await refreshPanel();
  } catch (error) {
    panelState.error = errorMessage(error);
    panelState.busy = false;
    renderPanel();
  }
}

const PersonalTasksPanel = typeof HTMLElement === "function" ? class extends HTMLElement {
  connectedCallback() {
    activePanel = this;
    resetForSession();
    this.addEventListener("click", this.onClick);
    this.addEventListener("submit", this.onSubmit);
    this.addEventListener("input", this.onInput);
    this.addEventListener("change", this.onChange);
    renderPanel();
    if (!panelState.loaded && !panelState.busy) void refreshPanel();
  }

  disconnectedCallback() {
    this.removeEventListener("click", this.onClick);
    this.removeEventListener("submit", this.onSubmit);
    this.removeEventListener("input", this.onInput);
    this.removeEventListener("change", this.onChange);
    if (activePanel === this) activePanel = null;
  }

  onClick = (event) => {
    const control = event.target.closest("[data-pt-action]");
    if (!control) return;
    const action = control.dataset.ptAction;
    if (action === "refresh") void refreshPanel();
    if (action === "toggle-archived") { panelState.showArchived = !panelState.showArchived; void refreshPanel(); }
    if (action === "save") void updateTask(control.dataset.ptId, { title: panelState.edits[control.dataset.ptId] ?? taskById(control.dataset.ptId)?.title });
    if (action === "archive") void archiveTask(control.dataset.ptId);
    if (action === "reopen") void reopenTask(control.dataset.ptId);
    if (action === "import") void importTask(control.dataset.ptFingerprint);
    if (action === "undo-import") void undoImport(control.dataset.ptFingerprint);
  };

  onSubmit = (event) => {
    if (!event.target.closest("[data-pt-form='create']")) return;
    event.preventDefault();
    void createTask();
  };

  onInput = (event) => {
    if (event.target.matches("[data-pt-create-title]")) {
      panelState.createTitle = event.target.value;
      if (panelState.createKey && panelState.createTitle.trim() !== panelState.createKeyTitle) panelState.createKey = "";
    }
    const id = event.target.dataset.ptTitle;
    if (id) panelState.edits[id] = event.target.value;
  };

  onChange = (event) => {
    const id = event.target.dataset.ptStatus;
    if (id) void updateTask(id, { status: event.target.value });
  };
} : null;

if (PersonalTasksPanel && typeof customElements !== "undefined") {
  customElements.define("personal-tasks-panel", PersonalTasksPanel);
}
