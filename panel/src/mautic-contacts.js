import { readProductSession } from "../public/auth/session.js";

export const MAUTIC_CONTACTS_API = "https://mcp.zariszlif.pl/api/mautic";

export class MauticContactsApiError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = "MauticContactsApiError";
    this.status = status;
  }
}

export function createMauticContactsClient(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const storage = options.storage || globalThis.localStorage;
  const api = String(options.api || MAUTIC_CONTACTS_API).replace(/\/+$/, "");
  async function request(path, method = "GET", body) {
    const session = readProductSession(storage);
    if (!session || session.expired) throw new MauticContactsApiError("Zaloguj się do panelu ponownie.", 401);
    let response;
    try {
      response = await fetchImpl(`${api}${path}`, {
        method,
        cache: "no-store",
        headers: {
          authorization: `Bearer ${session.accessToken}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new MauticContactsApiError("Nie udało się połączyć z Mautic. Spróbuj ponownie.");
    }
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = response.status === 403
        ? "Tylko drużynowy może zarządzać kontaktami Mautic."
        : response.status === 409
          ? "Kontakt z tym adresem e-mail już istnieje. Wyszukaj go i użyj edycji."
        : response.status === 503
          ? "Integracja Mautic jest chwilowo niedostępna."
          : response.status === 502
            ? "Nie potwierdzono wyniku w Mautic. Najpierw wyszukaj kontakt przed ponowieniem."
            : "Operacja Mautic nie powiodła się. Sprawdź dane i spróbuj ponownie.";
      throw new MauticContactsApiError(message, response.status);
    }
    return payload;
  }
  return {
    search: (search = "") => request(`/contacts?search=${encodeURIComponent(search)}`),
    get: (id) => request(`/contacts/${encodeURIComponent(id)}`),
    create: (contact) => request("/contacts", "POST", contact),
    update: (id, contact) => request(`/contacts/${encodeURIComponent(id)}`, "PATCH", contact),
    tags: (search = "") => request(`/tags?search=${encodeURIComponent(search)}`),
    addTags: (id, tags) => request(`/contacts/${encodeURIComponent(id)}/tags`, "POST", { tags }),
  };
}

const escapeMauticHtml = (value) => String(value ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const state = { busy: false, result: "", error: "", selectedId: "", tags: [] };

export class MauticContactsPanel extends (typeof HTMLElement === "undefined" ? class {} : HTMLElement) {
  connectedCallback() {
    this.addEventListener("submit", this.onSubmit);
    this.addEventListener("click", this.onClick);
    this.render();
  }

  disconnectedCallback() {
    this.removeEventListener("submit", this.onSubmit);
    this.removeEventListener("click", this.onClick);
  }

  render() {
    if (!this.isConnected) return;
    const disabled = state.busy ? "disabled" : "";
    this.innerHTML = `<section class="work-section mautic-panel" aria-labelledby="mautic-title">
      <div class="section-label">MAUTIC · KONTAKTY</div><h2 id="mautic-title">Kontakty i tagi</h2>
      <p class="table-note">Dostęp ma drużynowy. Ten panel nie wysyła wiadomości ani nie zmienia zgód.</p>
      ${state.error ? `<p role="alert">${escapeMauticHtml(state.error)}</p>` : ""}
      ${state.result ? `<pre class="mautic-result">${escapeMauticHtml(state.result)}</pre>` : ""}
      <form data-mautic-form="search"><label class="field"><span>Szukaj kontaktów</span><input name="search" maxlength="200"/></label><button class="btn secondary" ${disabled}>Szukaj</button></form>
      <form data-mautic-form="contact"><h3>${state.selectedId ? `Edytuj kontakt #${escapeMauticHtml(state.selectedId)}` : "Nowy kontakt"}</h3>
        <label class="field"><span>Id kontaktu do edycji (pozostaw puste dla nowego)</span><input name="contactId" inputmode="numeric" value="${escapeMauticHtml(state.selectedId)}"/></label>
        ${state.selectedId ? "" : '<label class="field"><span>E-mail</span><input name="email" type="email" required maxlength="254"/></label>'}
        <label class="field"><span>Imię</span><input name="firstName" maxlength="100"/></label>
        <label class="field"><span>Nazwisko</span><input name="lastName" maxlength="100"/></label>
        <label class="field"><span>Telefon</span><input name="phone" maxlength="100"/></label>
        <label class="field"><span>Firma</span><input name="company" maxlength="100"/></label>
        <label class="field"><span>Stanowisko</span><input name="position" maxlength="100"/></label>
        <button class="btn" ${disabled}>${state.selectedId ? "Zapisz kontakt" : "Utwórz kontakt"}</button>
        ${state.selectedId ? '<button type="button" class="btn secondary" data-mautic-action="new">Wyczyść wybór</button>' : ""}
      </form>
      <form data-mautic-form="tags"><h3>Dodaj tag do kontaktu</h3>
        <label class="field"><span>Id kontaktu</span><input name="contactId" inputmode="numeric" required value="${escapeMauticHtml(state.selectedId)}"/></label>
        <label class="field"><span>Tag</span><input name="tag" list="mautic-tags" required maxlength="100" value="product-registered"/></label>
        <datalist id="mautic-tags">${state.tags.map((tag) => `<option value="${escapeMauticHtml(tag)}"></option>`).join("")}</datalist><button type="button" class="btn secondary" data-mautic-action="list-tags" ${disabled}>Pokaż istniejące tagi</button>
        <button class="btn" ${disabled}>Dodaj tag</button>
      </form>
    </section>`;
  }

  async perform(work) {
    if (state.busy) return;
    state.busy = true; state.error = ""; this.render();
    try {
      const result = await work(createMauticContactsClient());
      state.result = typeof result === "string" ? result : JSON.stringify(result, null, 2);
    } catch (error) {
      state.error = error instanceof MauticContactsApiError ? error.message : "Operacja nie powiodła się.";
    } finally {
      state.busy = false;
      this.render();
    }
  }

  onClick = (event) => {
    const action = event.target.closest("[data-mautic-action]")?.dataset.mauticAction;
    if (action === "new") { state.selectedId = ""; state.result = ""; state.error = ""; this.render(); }
    if (action === "list-tags") void this.perform(async (client) => {
      const result = await client.tags();
      const text = JSON.stringify(result);
      state.tags = [...new Set([...text.matchAll(/"tag"\s*:\s*"([^"]+)"/g)].map((match) => match[1]))];
      return result;
    });
  };

  onSubmit = (event) => {
    const form = event.target.closest("[data-mautic-form]");
    if (!form) return;
    event.preventDefault();
    const values = Object.fromEntries(new FormData(form).entries());
    if (form.dataset.mauticForm === "search") void this.perform((client) => client.search(String(values.search || "")));
    if (form.dataset.mauticForm === "contact") {
      const contact = Object.fromEntries(Object.entries(values).filter(([, value]) => String(value).trim()));
      const id = String(contact.contactId || "").trim();
      delete contact.contactId;
      if (id && !/^[1-9]\d*$/.test(id)) { state.error = "Id kontaktu musi być dodatnią liczbą całkowitą."; this.render(); return; }
      state.selectedId = id;
      void this.perform(async (client) => {
        const result = id
          ? await client.update(id, contact)
          : await client.create(contact);
        return result;
      });
    }
    if (form.dataset.mauticForm === "tags") {
      const id = String(values.contactId || "").trim();
      const tag = String(values.tag || "").trim();
      if (!/^[1-9]\d*$/.test(id) || !tag) { state.error = "Podaj prawidłowe id kontaktu i tag."; this.render(); return; }
      state.selectedId = id;
      void this.perform((client) => client.addTags(Number(id), [tag]));
    }
  };
}

if (typeof customElements !== "undefined" && !customElements.get("mautic-contacts-panel")) {
  customElements.define("mautic-contacts-panel", MauticContactsPanel);
}
