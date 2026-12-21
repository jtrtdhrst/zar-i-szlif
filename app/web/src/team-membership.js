import { parseAuthConfig, readProductSession } from "../public/auth/session.js";

// Team membership in Product Web on top of the ZARI-670 Supabase contract:
// authenticated RPCs for bootstrap/invite/accept/transfer plus RLS-scoped
// selects. Roles and e-mail identities are decided by the server; this module
// only renders what the server returns and never stores a second identity.
export const TEAM_ROLES = ["druzynowy", "member"];
export const TEAM_CONFIG_PATH = "auth/config.json";

export class TeamApiError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "TeamApiError";
    this.status = Number(options.status || 0);
    this.code = String(options.code || "team_api_error");
    this.detail = options.detail == null ? "" : String(options.detail);
  }
}

// Server messages are the migration's own SQLSTATE messages; each one maps to
// one user-visible Polish state so a raw database string is never rendered.
const SERVER_MESSAGES = {
  "authentication required": ["auth_expired", "Sesja Supabase wygasła. Zaloguj się ponownie w panelu."],
  "only the drużynowy may invite": ["denied", "Tylko drużynowy może zapraszać nowych członków."],
  "only the drużynowy may transfer leadership": ["denied", "Tylko drużynowy może przekazać przewodzenie."],
  "a verified email identity is required": ["email_required", "Konto nie ma zweryfikowanego adresu e-mail."],
  "a valid email address is required": ["email_required", "Podaj prawidłowy adres e-mail."],
  "the invited person has no product account yet": ["invitee_missing", "Ta osoba nie ma jeszcze konta w Produkcie."],
  "you already lead this team": ["already_leader", "Już przewodzisz temu zastępowi."],
  "invitation is no longer valid": ["invitation_invalid", "Zaproszenie wygasło lub zostało unieważnione."],
  "the team is no longer active": ["team_inactive", "Zastęp nie jest już aktywny."],
  "invitation has already been used": ["invitation_used", "To zaproszenie zostało już wykorzystane."],
  "transfer leadership of your current team first": ["transfer_required", "Najpierw przekaż przewodzenie w obecnym zastępie."],
  "a different member must become druzynowy": ["same_leader", "Wybierz innego członka na drużynowego."],
  "the new druzynowy must be an active member of this team": ["not_member", "Nowy drużynowy musi być aktywnym członkiem tego zastępu."],
};

export function mapTeamError(status, payload) {
  const detail = String(payload?.message || "");
  const sqlState = String(payload?.code || "");
  const known = SERVER_MESSAGES[detail];
  if (known) return new TeamApiError(known[1], { status, code: known[0], detail });
  if (status === 401) {
    return new TeamApiError("Sesja Supabase wygasła. Zaloguj się ponownie w panelu.", { status, code: "auth_expired", detail });
  }
  if (sqlState === "42501" || status === 403) {
    return new TeamApiError("Brak uprawnień do tej operacji w zastępie.", { status, code: "denied", detail });
  }
  if (sqlState === "P0002" || status === 404) {
    return new TeamApiError("Zaproszenie nie istnieje.", { status, code: "not_found", detail });
  }
  if (sqlState === "23505") {
    return new TeamApiError("Ten e-mail jest już przypisany do innego konta.", { status, code: "conflict", detail });
  }
  if (sqlState === "23514") {
    return new TeamApiError("Zastęp musi mieć dokładnie jednego drużynowego.", { status, code: "conflict", detail });
  }
  if (sqlState === "22023" || status === 400 || status === 422) {
    return new TeamApiError("Operacja nie jest dozwolona w obecnym stanie zastępu.", { status, code: "invalid", detail });
  }
  return new TeamApiError("Usługa zastępu jest chwilowo niedostępna. Spróbuj ponownie.", {
    status,
    code: "upstream_error",
    detail,
  });
}

function rpcValue(payload, text) {
  if (payload != null) return payload;
  const raw = String(text || "").trim();
  if (!raw) return null;
  if (raw.startsWith('"')) {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return raw;
}

export function createTeamClient(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const storage = options.storage || globalThis.localStorage;
  const now = options.now || Date.now;
  const config = options.config || null;
  if (!config || !config.supabaseUrl || !config.supabaseAnonKey) {
    throw new TeamApiError("Brak konfiguracji Supabase dla zastępu.", { code: "config_missing" });
  }
  const restUrl = `${String(config.supabaseUrl).replace(/\/+$/, "")}/rest/v1`;

  const currentSession = () => {
    const session = readProductSession(storage, now());
    if (!session) throw new TeamApiError("Brak sesji Supabase. Zaloguj się w panelu.", { code: "auth_missing" });
    if (session.expired) throw new TeamApiError("Sesja Supabase wygasła. Zaloguj się ponownie w panelu.", { code: "auth_expired" });
    return session;
  };

  const request = async (method, path, body) => {
    const session = currentSession();
    let response;
    try {
      response = await fetchImpl(`${restUrl}${path}`, {
        method,
        cache: "no-store",
        headers: {
          accept: "application/json",
          apikey: config.supabaseAnonKey,
          authorization: `Bearer ${session.accessToken}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new TeamApiError("Nie udało się połączyć z usługą zastępu. Sprawdź połączenie i spróbuj ponownie.", {
        code: "network_error",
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
    if (!response.ok) throw mapTeamError(response.status, payload);
    return { payload, text };
  };

  const rpc = async (name, args = {}) => {
    const { payload, text } = await request("POST", `/rpc/${name}`, args);
    return rpcValue(payload, text);
  };

  const select = async (table, query) => {
    const { payload } = await request("GET", `/${table}?${query}`);
    return Array.isArray(payload) ? payload : [];
  };

  const bootstrap = async () => {
    const teamId = await rpc("product_team_bootstrap");
    if (typeof teamId !== "string" || !teamId) {
      throw new TeamApiError("Usługa zastępu nie zwróciła identyfikatora zastępu.", { code: "invalid_response" });
    }
    return teamId;
  };

  const team = async (teamId) =>
    (await select("product_teams", `select=id,name,created_at&id=eq.${encodeURIComponent(teamId)}`))[0] || null;

  const members = async (teamId) =>
    select(
      "product_team_memberships",
      `select=team_id,user_id,role,joined_at&team_id=eq.${encodeURIComponent(teamId)}&left_at=is.null&order=joined_at.asc`
    );

  const invitations = async (teamId) =>
    select(
      "product_team_invitations",
      `select=id,team_id,invitee_id,created_at,expires_at,accepted_at,revoked_at&team_id=eq.${encodeURIComponent(teamId)}&order=created_at.desc`
    );

  // ZARI-682 recipient-only RLS lets the invitee read invitations addressed to
  // them; the explicit filter keeps the query scoped even before that policy
  // is live and never asks for another person's rows.
  const inviteeInvitations = async (userId) =>
    select(
      "product_team_invitations",
      `select=id,team_id,created_at,expires_at&invitee_id=eq.${encodeURIComponent(userId)}&accepted_at=is.null&revoked_at=is.null&order=created_at.desc`
    );

  const invite = async (email) => {
    const invitationId = await rpc("product_team_invite", { p_email: String(email) });
    if (typeof invitationId !== "string" || !invitationId) {
      throw new TeamApiError("Usługa zastępu nie zwróciła identyfikatora zaproszenia.", { code: "invalid_response" });
    }
    return invitationId;
  };

  const accept = async (invitationId) => rpc("product_team_accept_invitation", { p_invitation_id: String(invitationId) });

  const transferLeadership = async (newLeaderId) => {
    await rpc("product_team_transfer_leadership", { p_new_leader: String(newLeaderId) });
  };

  const load = async (knownTeamId) => {
    const session = currentSession();
    const teamId = knownTeamId || (await bootstrap());
    const [teamRow, memberRows, invitationRows, inboxRows] = await Promise.all([
      team(teamId),
      members(teamId),
      invitations(teamId),
      inviteeInvitations(session.userId),
    ]);
    return { teamId, team: teamRow, members: memberRows, invitations: invitationRows, inbox: inboxRows };
  };

  return { bootstrap, team, members, invitations, invite, accept, transferLeadership, load };
}

export function normalizeTeamData({ teamId, team, members, invitations, inbox, name } = {}) {
  const normalizedMembers = (Array.isArray(members) ? members : [])
    .map((member) => ({
      userId: String(member?.user_id || member?.userId || ""),
      role: TEAM_ROLES.includes(member?.role) ? member.role : "member",
      joinedAt: String(member?.joined_at || member?.joinedAt || ""),
    }))
    .filter((member) => member.userId);
  return {
    teamId: String(teamId || team?.id || ""),
    name: String(team?.name || name || "Zastęp"),
    members: normalizedMembers,
    leader: normalizedMembers.find((member) => member.role === "druzynowy") || null,
    invitations: (Array.isArray(invitations) ? invitations : [])
      .map((invitation) => ({
        id: String(invitation?.id || ""),
        inviteeId: String(invitation?.invitee_id || invitation?.inviteeId || ""),
        expiresAt: String(invitation?.expires_at || invitation?.expiresAt || ""),
        accepted: Boolean(invitation?.accepted_at || invitation?.accepted),
        revoked: Boolean(invitation?.revoked_at || invitation?.revoked),
      }))
      .filter((invitation) => invitation.id),
    inbox: (Array.isArray(inbox) ? inbox : [])
      .map((invitation) => ({
        id: String(invitation?.id || ""),
        teamId: String(invitation?.team_id || invitation?.teamId || ""),
        createdAt: String(invitation?.created_at || invitation?.createdAt || ""),
        expiresAt: String(invitation?.expires_at || invitation?.expiresAt || ""),
      }))
      .filter((invitation) => invitation.id),
  };
}

export function teamSessionKey(session) {
  if (!session) return "";
  return `${session.userId || ""}|${session.email || ""}`;
}

// The invitee can never list invitations (RLS exposes them to the leader only),
// so the leader delivers the UUID as a link and the app prefills the accept form.
export function invitationLink(baseUrl, invitationId) {
  const url = new URL(baseUrl);
  url.searchParams.set("invite", String(invitationId));
  return url.href;
}

export function inviteCodeFromSearch(search) {
  try {
    return String(new URLSearchParams(search).get("invite") || "").trim();
  } catch {
    return "";
  }
}

function teamSessionLabel(session) {
  if (!session) return "Brak sesji Supabase. Zaloguj się w panelu, aby zobaczyć zastęp.";
  if (session.expired) return "Sesja Supabase wygasła. Zaloguj się ponownie w panelu.";
  return `Zalogowano jako ${session.email || session.userId || "użytkownik"}`;
}

export function escapeTeamHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function memberLabel(member, viewerId) {
  const shortId = member.userId.slice(0, 8);
  return `${shortId}${viewerId && member.userId === viewerId ? " (Ty)" : ""}`;
}

export function renderTeamPanel(state = {}, session = null) {
  const status = String(state.status || (session ? "idle" : "signed_out"));
  const busy = Boolean(state.busy);
  const disabled = busy ? "disabled" : "";
  const errorBlock = state.error
    ? `<p class="tm-error" role="alert">${escapeTeamHtml(state.error.message || "Nie udało się wykonać operacji.")}</p>`
    : "";
  const noticeBlock = state.notice ? `<p class="tm-notice" role="status">${escapeTeamHtml(state.notice)}</p>` : "";
  const data = state.data ? normalizeTeamData(state.data) : null;
  const viewerId = session?.userId || "";
  const isLeader = Boolean(data?.leader && viewerId && data.leader.userId === viewerId);

  let body = "";
  if (status === "signed_out") {
    body = `<p class="tm-empty">Brak sesji Supabase. Zaloguj się w panelu, aby zobaczyć swój zastęp.</p>`;
  } else if (status === "loading" || status === "idle") {
    body = `<p class="tm-empty">Ładowanie zastępu…</p>`;
  } else if (status === "error" && !data) {
    body = `${errorBlock}<div class="tm-actions"><button type="button" class="pt-button secondary" data-tm-action="retry" ${disabled}>Spróbuj ponownie</button></div>`;
  } else if (data) {
    const others = data.members.filter((member) => member.userId !== viewerId);
    const memberRows = data.members
      .map((member) => {
        const leaderBadge = member.role === "druzynowy" ? `<span class="tm-badge">Drużynowy</span>` : "";
        const since = member.joinedAt ? `<span class="tm-date">od ${escapeTeamHtml(member.joinedAt.slice(0, 10))}</span>` : "";
        return `<li class="tm-member${member.role === "druzynowy" ? " is-leader" : ""}"><b>${escapeTeamHtml(memberLabel(member, viewerId))}</b>${leaderBadge}${since}</li>`;
      })
      .join("");
    const invitationRows = data.invitations
      .map((invitation) => {
        const stateLabel = invitation.accepted ? " · przyjęte" : invitation.revoked ? " · unieważnione" : "";
        const expires = invitation.expiresAt ? ` · ważne do ${escapeTeamHtml(invitation.expiresAt.slice(0, 10))}` : "";
        const copy =
          invitation.accepted || invitation.revoked
            ? ""
            : `<button type="button" class="pt-button secondary" data-tm-action="copy-invite" data-tm-invitation="${escapeTeamHtml(invitation.id)}">Kopiuj link</button>`;
        return `<li><code>${escapeTeamHtml(invitation.id)}</code><span>${escapeTeamHtml(invitation.inviteeId.slice(0, 8))}${expires}${stateLabel}</span>${copy}</li>`;
      })
      .join("");
    const inviteeInboxRows = data.inbox
      .map(
        (invitation) =>
          `<li><span>Zaproszenie${invitation.createdAt ? ` z ${escapeTeamHtml(invitation.createdAt.slice(0, 10))}` : ""}${invitation.expiresAt ? ` · ważne do ${escapeTeamHtml(invitation.expiresAt.slice(0, 10))}` : ""}</span><button type="button" class="pt-button" data-tm-action="accept-invite" data-tm-invitation="${escapeTeamHtml(invitation.id)}" ${disabled}>Dołącz</button></li>`
      )
      .join("");
    const inviteForm = isLeader
      ? `<form class="tm-form" data-tm-form="invite">
          <label class="field"><span>Zaproś osobę (e-mail konta)</span><input type="email" data-tm-field="email" required autocomplete="off" placeholder="osoba@example.com"/></label>
          <button type="submit" class="pt-button" ${disabled}>Zaproś</button>
        </form>
        <section class="tm-invitations"><h3>Zaproszenia</h3>${invitationRows ? `<ul>${invitationRows}</ul>` : `<p class="tm-muted">Brak zaproszeń.</p>`}</section>`
      : "";
    const transferForm = isLeader && others.length
      ? `<form class="tm-form" data-tm-form="transfer">
          <label class="field"><span>Przekaż przewodzenie</span><select data-tm-field="leader" required>${others
            .map((member) => `<option value="${escapeTeamHtml(member.userId)}">${escapeTeamHtml(memberLabel(member, viewerId))}</option>`)
            .join("")}</select></label>
          <button type="submit" class="pt-button secondary" ${disabled}>Przekaż</button>
        </form>`
      : "";
    body = `
      <div class="tm-summary">
        <p><b>${data.members.length}</b> ${data.members.length === 1 ? "członek" : "członków"} · drużynowy: ${data.leader ? escapeTeamHtml(memberLabel(data.leader, viewerId)) : "brak"}</p>
        ${isLeader ? "" : `<p class="tm-muted">Dołączysz do innego zastępu przez zaproszenie od jego drużynowego.</p>`}
      </div>
      ${errorBlock}${noticeBlock}
      <ul class="tm-members">${memberRows}</ul>
      ${inviteForm}
      ${transferForm}
      <section class="tm-invitations"><h3>Twoje zaproszenia</h3>${inviteeInboxRows ? `<ul>${inviteeInboxRows}</ul>` : `<p class="tm-muted">Brak oczekujących zaproszeń.</p>`}</section>
      <form class="tm-form" data-tm-form="accept">
        <label class="field"><span>Masz zaproszenie? Wklej jego identyfikator</span><input data-tm-field="invitation" required autocomplete="off" placeholder="identyfikator zaproszenia" value="${escapeTeamHtml(state.inviteCode || "")}"/></label>
        <button type="submit" class="pt-button secondary" ${disabled}>Dołącz do zastępu</button>
      </form>`;
  }

  return `<section class="tm-card" aria-label="Zastęp">
    <header class="tm-head"><div><p class="dashboard-kicker">Zastęp w koncie</p><h2>${escapeTeamHtml(data?.name || "Zastęp")}</h2></div><p class="tm-session ${session?.expired ? "is-off" : "is-ok"}">${escapeTeamHtml(teamSessionLabel(session))}</p></header>
    ${body}
  </section>`;
}

const teamPanelState = { key: "", status: "idle", data: null, error: null, notice: "", busy: false, inviteCode: "" };
let teamConfigPromise = null;
const teamEnrollments = new Map();
let teamEnrollmentState = { key: "", status: "idle", teamId: null, error: null };

function currentTeamSession() {
  try {
    return readProductSession(globalThis.localStorage, Date.now());
  } catch {
    return null;
  }
}

async function teamClient() {
  if (!teamConfigPromise) {
    teamConfigPromise = (async () => {
      const response = await globalThis.fetch(new URL(TEAM_CONFIG_PATH, document.baseURI).href, { cache: "no-store" });
      if (!response.ok) throw new TeamApiError("Nie udało się wczytać konfiguracji Supabase.", { code: "config_unavailable" });
      const config = parseAuthConfig(await response.json());
      if (!config) throw new TeamApiError("Konfiguracja Supabase jest nieprawidłowa.", { code: "config_invalid" });
      return createTeamClient({ config });
    })().catch((error) => {
      teamConfigPromise = null;
      throw error;
    });
  }
  return teamConfigPromise;
}

export function currentTeamEnrollment() {
  return { ...teamEnrollmentState, error: teamEnrollmentState.error ? { ...teamEnrollmentState.error } : null };
}

// Authenticated app entry enrolls once per page load, independent of the team
// page. Bootstrap is idempotent on the server, so repeated sessions never
// create another team; a failure is recorded (not cached) so the next retry or
// session transition runs the same idempotent bootstrap again.
export async function ensureTeamEnrollment(options = {}) {
  const session = options.session || currentTeamSession();
  if (!session || session.expired) return null;
  const cache = options.cache || teamEnrollments;
  const key = teamSessionKey(session);
  if (cache.has(key)) return cache.get(key);
  // A late result from an older session must not overwrite the current one.
  const settle = (next) => {
    if (teamEnrollmentState.key === key) teamEnrollmentState = next;
  };
  teamEnrollmentState = { key, status: "pending", teamId: null, error: null };
  const pending = Promise.resolve().then(async () => {
    try {
      const client = options.client || (await teamClient());
      const teamId = await client.bootstrap();
      settle({ key, status: "ready", teamId, error: null });
      return teamId;
    } catch (error) {
      cache.delete(key);
      settle({
        key,
        status: "error",
        teamId: null,
        error: { code: error?.code || "enrollment_failed", message: error?.message || "Nie udało się przypisać do zastępu. Spróbuj ponownie." },
      });
      return null;
    }
  });
  cache.set(key, pending);
  return pending;
}

export async function retryTeamEnrollment(options = {}) {
  const session = options.session || currentTeamSession();
  if (!session || session.expired) return null;
  const cache = options.cache || teamEnrollments;
  cache.delete(teamSessionKey(session));
  teamEnrollmentState = { key: teamSessionKey(session), status: "idle", teamId: null, error: null };
  return ensureTeamEnrollment({ ...options, session });
}

const HTMLElementBase = typeof HTMLElement === "undefined" ? class {} : HTMLElement;

export class TeamMembershipPanel extends HTMLElementBase {
  connectedCallback() {
    if (this.started) return;
    this.started = true;
    this.addEventListener("click", this.onClick);
    this.addEventListener("submit", this.onSubmit);
    const inviteCode = typeof location === "undefined" ? "" : inviteCodeFromSearch(location.search);
    if (inviteCode) teamPanelState.inviteCode = inviteCode;
    this.render();
    void this.load();
  }

  disconnectedCallback() {
    this.started = false;
    this.removeEventListener("click", this.onClick);
    this.removeEventListener("submit", this.onSubmit);
  }

  render() {
    if (this.isConnected) this.innerHTML = renderTeamPanel(teamPanelState, currentTeamSession());
  }

  async load() {
    const session = currentTeamSession();
    const key = teamSessionKey(session);
    if (teamPanelState.key !== key) {
      teamPanelState.key = key;
      teamPanelState.status = key ? "loading" : "signed_out";
      teamPanelState.data = null;
      teamPanelState.error = null;
      teamPanelState.notice = "";
    }
    if (!session) {
      teamPanelState.status = "signed_out";
      this.render();
      return;
    }
    if (session.expired) {
      teamPanelState.status = "error";
      teamPanelState.error = { code: "auth_expired", message: "Sesja Supabase wygasła. Zaloguj się ponownie w panelu." };
      this.render();
      return;
    }
    if (!teamPanelState.data) {
      teamPanelState.status = "loading";
      this.render();
    }
    try {
      const teamId = await ensureTeamEnrollment();
      const enrollment = currentTeamEnrollment();
      // A failed enrollment is a retryable state, never a ready team view.
      if (!teamId && enrollment.status === "error" && enrollment.key === key) {
        throw new TeamApiError(enrollment.error.message, { code: enrollment.error.code });
      }
      const data = await (await teamClient()).load(teamId || undefined);
      teamPanelState.status = "ready";
      teamPanelState.data = data;
      teamPanelState.error = null;
    } catch (error) {
      teamPanelState.status = "error";
      teamPanelState.error = { code: error?.code || "error", message: error?.message || "Nie udało się pobrać zastępu." };
    }
    this.render();
  }

  async perform(work) {
    if (teamPanelState.busy) return;
    teamPanelState.busy = true;
    teamPanelState.error = null;
    teamPanelState.notice = "";
    this.render();
    try {
      const client = await teamClient();
      teamPanelState.notice = (await work(client)) || "";
    } catch (error) {
      teamPanelState.error = { code: error?.code || "error", message: error?.message || "Nie udało się wykonać operacji." };
    } finally {
      teamPanelState.busy = false;
    }
    await this.load();
  }

  onClick = (event) => {
    const target = event.target.closest("[data-tm-action]");
    if (!target || !this.contains(target)) return;
    const action = target.getAttribute("data-tm-action");
    if (action === "retry") void this.load();
    if (action === "copy-invite") void this.copyInvitation(target.getAttribute("data-tm-invitation"));
    if (action === "accept-invite") {
      const invitationId = target.getAttribute("data-tm-invitation");
      void this.perform(async (client) => {
        await client.accept(invitationId);
        teamPanelState.inviteCode = "";
        return "Dołączono do zastępu.";
      });
    }
  };

  async copyInvitation(invitationId) {
    if (!invitationId) return;
    const link = invitationLink(location.href, invitationId);
    try {
      await navigator.clipboard.writeText(link);
      teamPanelState.notice = `Link zaproszenia skopiowany: ${link}`;
    } catch {
      teamPanelState.notice = `Skopiuj link zaproszenia i wyślij go zaproszonej osobie: ${link}`;
    }
    this.render();
  }

  onSubmit = (event) => {
    const form = event.target.closest("[data-tm-form]");
    if (!form || !this.contains(form)) return;
    event.preventDefault();
    const formType = form.getAttribute("data-tm-form");
    const field = (name) => form.querySelector(`[data-tm-field="${name}"]`)?.value || "";
    if (formType === "invite") {
      const email = field("email").trim();
      void this.perform(async (client) => {
        const invitationId = await client.invite(email);
        return `Zaproszenie utworzone: ${invitationId}`;
      });
    } else if (formType === "transfer") {
      const leaderId = field("leader");
      void this.perform(async (client) => {
        await client.transferLeadership(leaderId);
        return "Przewodzenie zostało przekazane.";
      });
    } else if (formType === "accept") {
      const invitationId = field("invitation").trim();
      void this.perform(async (client) => {
        await client.accept(invitationId);
        teamPanelState.inviteCode = "";
        return "Dołączono do zastępu.";
      });
    }
  };
}

if (typeof customElements !== "undefined") {
  customElements.define("team-membership-panel", TeamMembershipPanel);
}
