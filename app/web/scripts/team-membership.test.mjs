import test from "node:test";
import assert from "node:assert/strict";
import {
  TeamApiError,
  createTeamClient,
  currentTeamEnrollment,
  ensureTeamEnrollment,
  inviteCodeFromSearch,
  invitationLink,
  mapTeamError,
  normalizeTeamData,
  renderTeamPanel,
  retryTeamEnrollment,
  teamSessionKey,
} from "../src/team-membership.js";

const SUPABASE_URL = "https://supabase.test";
const ANON_KEY = "sb_publishable_fixture";
const CONFIG = { supabaseUrl: SUPABASE_URL, supabaseAnonKey: ANON_KEY };
const SESSION_KEY = "sb-r2gnunvpkqwmuew1tupbf7lx-auth-token";

function createStorage(entries = {}) {
  const data = new Map(Object.entries(entries));
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => {
      data.set(key, String(value));
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

function sessionFor(user, { expiresInSeconds = 3600, accessToken } = {}) {
  return JSON.stringify({
    access_token: accessToken || `token-${user.id}`,
    refresh_token: "refresh-token",
    expires_at: Math.floor(Date.now() / 1000) + expiresInSeconds,
    user: { id: user.id, email: user.email },
  });
}

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (payload === undefined ? "" : JSON.stringify(payload)),
  };
}

// In-memory stand-in for PostgREST + the ZARI-670 RPCs: the same RLS scoping,
// leader-only writes and SQLSTATE messages as the migration, so the browser
// client is tested against the real contract shape, including denials.
function createFakeSupabase() {
  const users = new Map();
  const profiles = new Map();
  const teams = new Map();
  const memberships = [];
  const invitations = new Map();
  const requests = [];
  let counter = 0;
  const nextId = (prefix) => `${prefix}-${String(++counter).padStart(4, "0")}`;
  const nowIso = () => new Date().toISOString();
  const futureIso = (days) => new Date(Date.now() + days * 86400000).toISOString();
  const statusFor = (code) => ({ "42501": 403, "22023": 400, P0002: 404, "23505": 409, "23514": 400 })[code] || 400;
  const sqlError = (code, message) => jsonResponse(statusFor(code), { code, message });

  const registerUser = ({ id, email }) => {
    const normalized = String(email).trim().toLowerCase();
    if (profiles.has(normalized)) {
      const error = new Error('duplicate key value violates unique constraint "product_user_profiles_email_normalized_key"');
      error.code = "23505";
      throw error;
    }
    const user = { id, email: normalized };
    users.set(id, user);
    profiles.set(normalized, id);
    return user;
  };

  const activeMembership = (userId) => memberships.find((member) => member.user_id === userId && !member.left_at) || null;
  const teamMembers = (teamId) => memberships.filter((member) => member.team_id === teamId && !member.left_at);
  const callerOf = (headers) => {
    const raw = String(headers?.authorization || headers?.Authorization || "").replace(/^Bearer /, "");
    const match = raw.match(/^token-(.+)$/);
    if (!match) return null;
    const userId = match[1].split(":")[0];
    return users.has(userId) ? userId : null;
  };

  const fetch = async (url, options = {}) => {
    const requestUrl = new URL(url);
    const method = options.method || "GET";
    const headers = options.headers || {};
    const body = options.body ? JSON.parse(options.body) : undefined;
    const callerId = callerOf(headers);
    requests.push({ method, path: requestUrl.pathname, search: requestUrl.search, callerId, headers, body });
    if (headers.apikey !== ANON_KEY) return jsonResponse(401, { message: "No API key found in request" });
    const caller = users.get(callerId);
    if (!caller) return jsonResponse(401, { message: "JWT expired" });
    const path = requestUrl.pathname;

    if (path === "/rest/v1/rpc/product_team_bootstrap" && method === "POST") {
      const current = activeMembership(callerId);
      if (current) return jsonResponse(200, current.team_id);
      const team = { id: nextId("team"), name: `Zastęp ${callerId.slice(0, 8)}`, created_by: callerId, created_at: nowIso() };
      teams.set(team.id, team);
      memberships.push({ id: nextId("mem"), team_id: team.id, user_id: callerId, role: "druzynowy", joined_at: nowIso(), left_at: null });
      return jsonResponse(200, team.id);
    }

    if (path === "/rest/v1/rpc/product_team_invite" && method === "POST") {
      const current = activeMembership(callerId);
      if (!current || current.role !== "druzynowy") return sqlError("42501", "only the drużynowy may invite");
      const email = String(body?.p_email || "").trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return sqlError("22023", "a valid email address is required");
      const inviteeId = profiles.get(email);
      if (!inviteeId) return sqlError("22023", "the invited person has no product account yet");
      const pending = [...invitations.values()].find(
        (invitation) =>
          invitation.team_id === current.team_id &&
          invitation.invitee_id === inviteeId &&
          !invitation.accepted_at &&
          !invitation.revoked_at
      );
      if (pending) return jsonResponse(200, pending.id);
      const invitation = {
        id: nextId("inv"),
        team_id: current.team_id,
        invitee_id: inviteeId,
        invited_by: callerId,
        created_at: nowIso(),
        expires_at: futureIso(14),
        accepted_at: null,
        revoked_at: null,
      };
      invitations.set(invitation.id, invitation);
      return jsonResponse(200, invitation.id);
    }

    if (path === "/rest/v1/rpc/product_team_accept_invitation" && method === "POST") {
      const invitation = invitations.get(String(body?.p_invitation_id || ""));
      if (!invitation || invitation.invitee_id !== callerId) return sqlError("P0002", "invitation not found");
      if (invitation.accepted_at) return jsonResponse(200, invitation.team_id);
      if (invitation.revoked_at || new Date(invitation.expires_at) <= new Date()) {
        return sqlError("22023", "invitation is no longer valid");
      }
      const current = activeMembership(callerId);
      if (current && current.team_id === invitation.team_id) {
        invitation.accepted_at = nowIso();
        return jsonResponse(200, invitation.team_id);
      }
      if (current && current.role === "druzynowy" && teamMembers(current.team_id).length > 1) {
        return sqlError("22023", "transfer leadership of your current team first");
      }
      if (current) current.left_at = nowIso();
      memberships.push({
        id: nextId("mem"),
        team_id: invitation.team_id,
        user_id: callerId,
        role: "member",
        joined_at: nowIso(),
        left_at: null,
      });
      invitation.accepted_at = nowIso();
      return jsonResponse(200, invitation.team_id);
    }

    if (path === "/rest/v1/rpc/product_team_transfer_leadership" && method === "POST") {
      const current = activeMembership(callerId);
      if (!current || current.role !== "druzynowy") return sqlError("42501", "only the drużynowy may transfer leadership");
      const newLeaderId = String(body?.p_new_leader || "");
      if (newLeaderId === callerId) return sqlError("22023", "a different member must become druzynowy");
      const target = teamMembers(current.team_id).find((member) => member.user_id === newLeaderId);
      if (!target) return sqlError("22023", "the new druzynowy must be an active member of this team");
      current.role = "member";
      target.role = "druzynowy";
      return jsonResponse(204, undefined);
    }

    if (path === "/rest/v1/product_teams" && method === "GET") {
      const current = activeMembership(callerId);
      if (!current) return jsonResponse(200, []);
      const filter = requestUrl.searchParams.get("id");
      const teamId = filter?.startsWith("eq.") ? filter.slice(3) : null;
      const team = teams.get(current.team_id);
      if (!team || (teamId && teamId !== team.id)) return jsonResponse(200, []);
      return jsonResponse(200, [{ id: team.id, name: team.name, created_at: team.created_at }]);
    }

    if (path === "/rest/v1/product_team_memberships" && method === "GET") {
      const current = activeMembership(callerId);
      const filter = requestUrl.searchParams.get("team_id");
      const teamId = filter?.startsWith("eq.") ? filter.slice(3) : null;
      if (!current || (teamId && teamId !== current.team_id)) return jsonResponse(200, []);
      const rows = teamMembers(current.team_id).map(({ team_id, user_id, role, joined_at }) => ({ team_id, user_id, role, joined_at }));
      return jsonResponse(200, rows);
    }

    if (path === "/rest/v1/product_team_invitations" && method === "GET") {
      const inviteeFilter = requestUrl.searchParams.get("invitee_id");
      if (inviteeFilter) {
        // ZARI-682 recipient-only policy: a caller reads only rows addressed to them.
        const inviteeId = inviteeFilter.startsWith("eq.") ? inviteeFilter.slice(3) : null;
        const pendingOnly = requestUrl.searchParams.get("accepted_at") === "is.null";
        const unrevokedOnly = requestUrl.searchParams.get("revoked_at") === "is.null";
        const rows =
          inviteeId === callerId
            ? [...invitations.values()]
                .filter((invitation) => invitation.invitee_id === callerId)
                .filter((invitation) => !pendingOnly || !invitation.accepted_at)
                .filter((invitation) => !unrevokedOnly || !invitation.revoked_at)
                .map(({ id, team_id, created_at, expires_at }) => ({ id, team_id, created_at, expires_at }))
            : [];
        return jsonResponse(200, rows);
      }
      const current = activeMembership(callerId);
      const filter = requestUrl.searchParams.get("team_id");
      const teamId = filter?.startsWith("eq.") ? filter.slice(3) : null;
      if (!current || current.role !== "druzynowy" || (teamId && teamId !== current.team_id)) return jsonResponse(200, []);
      const rows = [...invitations.values()]
        .filter((invitation) => invitation.team_id === current.team_id)
        .map(({ id, team_id, invitee_id, created_at, expires_at, accepted_at, revoked_at }) => ({
          id,
          team_id,
          invitee_id,
          created_at,
          expires_at,
          accepted_at,
          revoked_at,
        }));
      return jsonResponse(200, rows);
    }

    return jsonResponse(404, { message: `not found: ${method} ${path}` });
  };

  return {
    fetch,
    users,
    profiles,
    teams,
    memberships,
    invitations,
    requests,
    registerUser,
    activeMembership,
    teamMembers,
  };
}

function seeded() {
  const fake = createFakeSupabase();
  const alice = fake.registerUser({ id: "user-alice", email: "alice@example.com" });
  const bob = fake.registerUser({ id: "user-bob", email: "bob@example.com" });
  const carol = fake.registerUser({ id: "user-carol", email: "carol@example.com" });
  return { fake, alice, bob, carol };
}

function clientFor(fake, storage) {
  return createTeamClient({ fetchImpl: fake.fetch, storage, config: CONFIG, now: Date.now });
}

test("signed-out and expired sessions never reach the network", async () => {
  const { fake, alice } = seeded();
  const storage = createStorage();
  const client = clientFor(fake, storage);
  await assert.rejects(
    client.bootstrap(),
    (error) => error instanceof TeamApiError && error.code === "auth_missing"
  );
  storage.setItem(SESSION_KEY, sessionFor(alice, { expiresInSeconds: -60 }));
  await assert.rejects(client.bootstrap(), (error) => error.code === "auth_expired");
  assert.equal(fake.requests.length, 0);
});

test("bootstrap provisions the personal team and load returns team, members and one leader", async () => {
  const { fake, alice } = seeded();
  const client = clientFor(fake, createStorage({ [SESSION_KEY]: sessionFor(alice) }));
  const teamId = await client.bootstrap();
  assert.match(teamId, /^team-/);
  const data = normalizeTeamData(await client.load());
  assert.equal(data.teamId, teamId);
  assert.equal(data.members.length, 1);
  assert.equal(data.leader.userId, alice.id);
  assert.equal(data.members[0].role, "druzynowy");
  assert.ok(!JSON.stringify(data).includes("alice@example.com"));
});

test("a leader invites by e-mail and the invitee joins the same team", async () => {
  const { fake, alice, bob } = seeded();
  const aliceClient = clientFor(fake, createStorage({ [SESSION_KEY]: sessionFor(alice) }));
  const bobClient = clientFor(fake, createStorage({ [SESSION_KEY]: sessionFor(bob) }));
  await aliceClient.bootstrap();
  const invitationId = await aliceClient.invite("bob@example.com");
  assert.match(invitationId, /^inv-/);
  assert.equal(await aliceClient.invite("bob@example.com"), invitationId, "a retry returns the pending invitation");

  await bobClient.bootstrap();
  const joinedTeamId = await bobClient.accept(invitationId);
  assert.equal(await bobClient.accept(invitationId), joinedTeamId, "accepting twice is idempotent");

  const aliceTeam = normalizeTeamData(await aliceClient.load());
  assert.equal(joinedTeamId, aliceTeam.teamId);
  assert.equal(aliceTeam.members.length, 2);
  assert.equal(aliceTeam.leader.userId, alice.id);
  assert.equal(aliceTeam.members.find((member) => member.userId === bob.id).role, "member");
  const bobTeam = normalizeTeamData(await bobClient.load());
  assert.equal(bobTeam.teamId, aliceTeam.teamId);
});

test("non-leaders and foreign teams are denied by the server contract", async () => {
  const { fake, alice, bob } = seeded();
  const aliceClient = clientFor(fake, createStorage({ [SESSION_KEY]: sessionFor(alice) }));
  const bobClient = clientFor(fake, createStorage({ [SESSION_KEY]: sessionFor(bob) }));
  await aliceClient.bootstrap();
  const invitationId = await aliceClient.invite("bob@example.com");
  await bobClient.bootstrap();
  await bobClient.accept(invitationId);

  await assert.rejects(bobClient.invite("carol@example.com"), (error) => error.code === "denied");
  await assert.rejects(bobClient.transferLeadership(alice.id), (error) => error.code === "denied");
  assert.deepEqual(await bobClient.members("team-foreign"), [], "RLS hides another team's members");
  await assert.rejects(bobClient.accept("inv-foreign"), (error) => error.code === "not_found");
});

test("an invitee sees and accepts their own pending invitation in-app", async () => {
  const { fake, alice, bob, carol } = seeded();
  const aliceClient = clientFor(fake, createStorage({ [SESSION_KEY]: sessionFor(alice) }));
  const bobClient = clientFor(fake, createStorage({ [SESSION_KEY]: sessionFor(bob) }));
  const carolClient = clientFor(fake, createStorage({ [SESSION_KEY]: sessionFor(carol) }));
  await aliceClient.bootstrap();
  const invitationId = await aliceClient.invite("bob@example.com");

  const bobData = normalizeTeamData(await bobClient.load());
  assert.deepEqual(bobData.inbox.map((invitation) => invitation.id), [invitationId]);
  assert.ok(!JSON.stringify(bobData.inbox).includes("bob@example.com"), "the inbox carries no e-mail");
  const carolData = normalizeTeamData(await carolClient.load());
  assert.deepEqual(carolData.inbox, [], "unrelated users never see the invitation");
  await assert.rejects(carolClient.accept(invitationId), (error) => error.code === "not_found");

  // Accept straight from the in-app inbox: no pasted UUID, no out-of-band link.
  const joinedTeamId = await bobClient.accept(bobData.inbox[0].id);
  const bobTeam = normalizeTeamData(await bobClient.load());
  assert.equal(bobTeam.teamId, joinedTeamId);
  assert.equal(bobTeam.leader.userId, alice.id);
  assert.deepEqual(bobTeam.inbox, [], "accepted invitations leave the inbox");
});

test("leadership transfer keeps exactly one leader and validates the target", async () => {
  const { fake, alice, bob, carol } = seeded();
  const aliceClient = clientFor(fake, createStorage({ [SESSION_KEY]: sessionFor(alice) }));
  const bobClient = clientFor(fake, createStorage({ [SESSION_KEY]: sessionFor(bob) }));
  await aliceClient.bootstrap();
  const invitationId = await aliceClient.invite("bob@example.com");
  await bobClient.bootstrap();
  await bobClient.accept(invitationId);

  await assert.rejects(aliceClient.transferLeadership(alice.id), (error) => error.code === "same_leader");
  await assert.rejects(aliceClient.transferLeadership(carol.id), (error) => error.code === "not_member");
  await aliceClient.transferLeadership(bob.id);

  const data = normalizeTeamData(await aliceClient.load());
  assert.equal(data.leader.userId, bob.id);
  assert.equal(data.members.filter((member) => member.role === "druzynowy").length, 1);
  assert.equal(data.members.find((member) => member.userId === alice.id).role, "member");
  await assert.rejects(aliceClient.invite("carol@example.com"), (error) => error.code === "denied");
});

test("invite errors are mapped and the profile e-mail stays unique", async () => {
  const { fake, alice } = seeded();
  const client = clientFor(fake, createStorage({ [SESSION_KEY]: sessionFor(alice) }));
  await client.bootstrap();
  await assert.rejects(client.invite("nobody@example.com"), (error) => error.code === "invitee_missing");
  await assert.rejects(client.invite("not-an-email"), (error) => error.code === "email_required");
  assert.throws(
    () => fake.registerUser({ id: "user-duplicate", email: "alice@example.com" }),
    (error) => error.code === "23505"
  );
  const conflict = mapTeamError(409, {
    code: "23505",
    message: 'duplicate key value violates unique constraint "product_user_profiles_email_normalized_key"',
  });
  assert.equal(conflict.code, "conflict");
  const guard = mapTeamError(400, { code: "23514", message: "team x must have exactly one active druzynowy" });
  assert.equal(guard.code, "conflict");
});

test("a refreshed session is reused and keeps the panel key", async () => {
  const { fake, alice } = seeded();
  const storage = createStorage({ [SESSION_KEY]: sessionFor(alice) });
  const client = clientFor(fake, storage);
  await client.load();

  const before = teamSessionKey({ userId: alice.id, email: alice.email, expiresAtMs: 1000 });
  const after = teamSessionKey({ userId: alice.id, email: alice.email, expiresAtMs: 2000 });
  assert.equal(before, after, "a token refresh does not reset the panel");
  assert.notEqual(before, teamSessionKey({ userId: "user-bob", email: "bob@example.com", expiresAtMs: 1000 }));

  storage.setItem(SESSION_KEY, sessionFor(alice, { accessToken: `token-${alice.id}:refreshed` }));
  await client.load();
  const lastRequest = fake.requests[fake.requests.length - 1];
  assert.equal(lastRequest.headers.authorization, `Bearer token-${alice.id}:refreshed`);
});

test("session entry enrolls once without mounting the team panel", async () => {
  const { fake, alice } = seeded();
  const storage = createStorage({ [SESSION_KEY]: sessionFor(alice) });
  const client = clientFor(fake, storage);
  const cache = new Map();
  const session = { userId: alice.id, email: alice.email, expired: false };
  const bootstrapCalls = () => fake.requests.filter((request) => request.path.endsWith("/product_team_bootstrap")).length;

  const teamId = await ensureTeamEnrollment({ client, session, cache });
  assert.match(teamId, /^team-/);
  assert.equal(bootstrapCalls(), 1);
  assert.equal(currentTeamEnrollment().status, "ready");
  assert.equal(currentTeamEnrollment().teamId, teamId);
  assert.ok(fake.activeMembership(alice.id), "first authenticated access creates the one team");

  // A refreshed token keeps the same session key: no second bootstrap.
  await ensureTeamEnrollment({ client, session: { ...session, expiresAtMs: 999 }, cache });
  assert.equal(bootstrapCalls(), 1);

  // Expired or signed-out sessions never reach the network.
  assert.equal(await ensureTeamEnrollment({ client, session: { ...session, expired: true }, cache }), null);
  assert.equal(await ensureTeamEnrollment({ client, session: null, cache }), null);
  assert.equal(bootstrapCalls(), 1);
  assert.equal(storage.getItem(SESSION_KEY) !== null, true, "the existing session is preserved");
});

test("a failed enrollment stays retryable and keeps the existing team", async () => {
  const { fake, alice } = seeded();
  const storage = createStorage({ [SESSION_KEY]: sessionFor(alice) });
  assert.match(await clientFor(fake, storage).bootstrap(), /^team-/);
  let failNext = true;
  const flakyFetch = async (...args) => {
    if (failNext) {
      failNext = false;
      throw new Error("network down");
    }
    return fake.fetch(...args);
  };
  const client = createTeamClient({ fetchImpl: flakyFetch, storage, config: CONFIG, now: Date.now });
  const cache = new Map();
  const session = { userId: alice.id, email: alice.email, expired: false };

  assert.equal(await ensureTeamEnrollment({ client, session, cache }), null);
  assert.equal(cache.size, 0, "a failure is not cached");
  assert.equal(currentTeamEnrollment().status, "error", "the failure is surfaced, not discarded");
  assert.equal(currentTeamEnrollment().error.code, "network_error");
  const teamId = await ensureTeamEnrollment({ client, session, cache });
  assert.equal(teamId, fake.activeMembership(alice.id).team_id, "the existing team is reused, not replaced");
  assert.equal(fake.teams.size, 1);
  assert.equal(currentTeamEnrollment().status, "ready");
  assert.equal(currentTeamEnrollment().teamId, teamId);
});

test("duplicate enrollment calls share one idempotent bootstrap", async () => {
  const { fake, alice } = seeded();
  const storage = createStorage({ [SESSION_KEY]: sessionFor(alice) });
  const client = clientFor(fake, storage);
  const cache = new Map();
  const session = { userId: alice.id, email: alice.email, expired: false };
  const [first, second] = await Promise.all([
    ensureTeamEnrollment({ client, session, cache }),
    ensureTeamEnrollment({ client, session, cache }),
  ]);
  assert.equal(first, second);
  assert.equal(fake.requests.filter((request) => request.path.endsWith("/product_team_bootstrap")).length, 1);
});

test("a denied enrollment stays retryable and never renders team actions as ready", async () => {
  const { alice } = seeded();
  const session = { userId: alice.id, email: alice.email, expired: false };
  let deny = true;
  const client = {
    bootstrap: async () => {
      if (deny) throw new TeamApiError("Tylko drużynowy może przekazać przewodzenie.", { status: 403, code: "denied" });
      return "team-1";
    },
  };
  const cache = new Map();
  assert.equal(await ensureTeamEnrollment({ client, session, cache }), null);
  const state = currentTeamEnrollment();
  assert.equal(state.status, "error");
  assert.equal(state.error.code, "denied");
  assert.match(state.error.message, /drużynowy/);
  const html = renderTeamPanel({ status: "error", error: state.error }, session);
  assert.match(html, /Spróbuj ponownie/);
  assert.doesNotMatch(html, /data-tm-form="invite"/);
  assert.doesNotMatch(html, /data-tm-form="transfer"/);

  deny = false;
  assert.equal(await retryTeamEnrollment({ client, session, cache }), "team-1");
  assert.equal(currentTeamEnrollment().status, "ready");
  assert.equal(currentTeamEnrollment().teamId, "team-1");
});

test("a session change enrolls the new identity instead of reusing the old state", async () => {
  const { fake, alice, bob } = seeded();
  const storage = createStorage({ [SESSION_KEY]: sessionFor(alice) });
  const client = clientFor(fake, storage);
  const cache = new Map();
  const first = await ensureTeamEnrollment({ client, session: { userId: alice.id, email: alice.email, expired: false }, cache });
  assert.match(first, /^team-/);
  storage.setItem(SESSION_KEY, sessionFor(bob));
  const second = await ensureTeamEnrollment({ client, session: { userId: bob.id, email: bob.email, expired: false }, cache });
  assert.match(second, /^team-/);
  assert.notEqual(second, first);
  assert.equal(currentTeamEnrollment().key, `${bob.id}|${bob.email}`);
  assert.equal(currentTeamEnrollment().teamId, second);
});

test("invitation links deliver the UUID and prefill the accept form", () => {
  const link = invitationLink("https://app.example/kompas/?tab=team", "inv-1234");
  assert.equal(link, "https://app.example/kompas/?tab=team&invite=inv-1234");
  assert.equal(inviteCodeFromSearch(new URL(link).search), "inv-1234");
  assert.equal(inviteCodeFromSearch("?foo=1"), "");

  const { alice, bob } = seeded();
  const data = normalizeTeamData({
    teamId: "team-1",
    team: { name: "Zastęp" },
    members: [{ user_id: alice.id, role: "druzynowy", joined_at: "2026-12-01T00:00:00Z" }],
    invitations: [
      { id: "inv-pending", invitee_id: bob.id, expires_at: "2026-12-30T00:00:00Z" },
      { id: "inv-used", invitee_id: bob.id, accepted_at: "2026-12-02T00:00:00Z" },
    ],
  });
  const view = renderTeamPanel({ status: "ready", data, inviteCode: "inv-1234" }, { userId: alice.id, email: alice.email });
  assert.match(view, /value="inv-1234"/);
  assert.match(view, /data-tm-action="copy-invite" data-tm-invitation="inv-pending"/);
  assert.ok(!view.includes('data-tm-invitation="inv-used"'), "accepted invitations cannot be copied again");
});

test("render covers signed-out, loading, ready and denied states", () => {
  const { alice, bob } = seeded();
  assert.match(renderTeamPanel({ status: "signed_out" }, null), /Zaloguj się/);
  assert.match(renderTeamPanel({ status: "loading" }, { userId: alice.id, email: alice.email }), /Ładowanie/);

  const data = normalizeTeamData({
    teamId: "team-1",
    team: { name: "<Zastęp>" },
    members: [
      { user_id: alice.id, role: "druzynowy", joined_at: "2026-12-01T00:00:00Z" },
      { user_id: bob.id, role: "member", joined_at: "2026-12-02T00:00:00Z" },
    ],
    invitations: [],
  });
  const leaderView = renderTeamPanel({ status: "ready", data }, { userId: alice.id, email: alice.email });
  assert.match(leaderView, /&lt;Zastęp&gt;/);
  assert.ok(!leaderView.includes("<Zastęp>"));
  assert.match(leaderView, /Drużynowy/);
  assert.match(leaderView, /\(Ty\)/);
  assert.match(leaderView, /data-tm-form="invite"/);
  assert.match(leaderView, /data-tm-form="transfer"/);

  const memberView = renderTeamPanel({ status: "ready", data }, { userId: bob.id, email: bob.email });
  assert.ok(!memberView.includes('data-tm-form="invite"'));
  assert.ok(!memberView.includes('data-tm-form="transfer"'));
  assert.match(memberView, /data-tm-form="accept"/);

  const inboxData = normalizeTeamData({
    teamId: "team-1",
    team: { name: "Zastęp" },
    members: [{ user_id: bob.id, role: "member", joined_at: "2026-12-02T00:00:00Z" }],
    inbox: [{ id: "inv-9", team_id: "team-1", expires_at: "2026-12-30T00:00:00Z" }],
  });
  const inboxView = renderTeamPanel({ status: "ready", data: inboxData }, { userId: bob.id, email: bob.email });
  assert.match(inboxView, /Twoje zaproszenia/);
  assert.match(inboxView, /data-tm-action="accept-invite" data-tm-invitation="inv-9"/);

  const denied = renderTeamPanel(
    { status: "error", error: { code: "denied", message: "Brak uprawnień do tej operacji." } },
    { userId: alice.id, email: alice.email }
  );
  assert.match(denied, /Brak uprawnień/);
  assert.match(denied, /data-tm-action="retry"/);
});

test("team operations never touch personal task drafts", async () => {
  const { fake, alice } = seeded();
  const storage = createStorage({
    [SESSION_KEY]: sessionFor(alice),
    "kompas-zbiorek-draft-v1": '{"title":"Szkic"}',
    "kompas-personal-task-imports-v1": '["import"]',
  });
  const client = clientFor(fake, storage);
  await client.load();
  await client.invite("bob@example.com");
  assert.equal(storage.getItem("kompas-zbiorek-draft-v1"), '{"title":"Szkic"}');
  assert.equal(storage.getItem("kompas-personal-task-imports-v1"), '["import"]');
});
