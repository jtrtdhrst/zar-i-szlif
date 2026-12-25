import test from "node:test";
import assert from "node:assert/strict";
import {
  createTeamService,
  TeamActionError,
  TeamEnrollmentError,
  teamBootstrapUrl,
  type TeamEnrollmentFailure,
} from "../src/teams.ts";
import { createFetchStub, TEST_TEAM_ID } from "./helpers/postgrest.ts";

const config = { url: "http://api-gw.internal:8000", anonKey: "anon-key-for-tests" };

test("enrollment calls the bootstrap RPC with the caller's token and no team argument", async () => {
  const stub = createFetchStub(() => ({ body: JSON.stringify(TEST_TEAM_ID) }));
  const teams = createTeamService({ config, fetchImpl: stub.fetchImpl });

  assert.equal(await teams.ensure("caller-token"), TEST_TEAM_ID);
  assert.equal(stub.calls.length, 1);
  const call = stub.calls[0]!;
  assert.equal(call.url, teamBootstrapUrl(config));
  assert.equal(call.url, `${config.url}/rest/v1/rpc/product_team_bootstrap`);
  assert.equal(call.init.method, "POST");
  const headers = call.init.headers as Record<string, string>;
  assert.equal(headers.authorization, "Bearer caller-token");
  assert.equal(headers.apikey, config.anonKey);
  assert.equal(headers["content-type"], "application/json");
  // Identity comes from the signed token, never from a request field.
  assert.equal(call.init.body, "{}");
});

test("repeated access delegates idempotency to the database function", async () => {
  const stub = createFetchStub(() => ({ body: JSON.stringify(TEST_TEAM_ID) }));
  const teams = createTeamService({ config, fetchImpl: stub.fetchImpl });

  assert.equal(await teams.ensure("caller-token"), TEST_TEAM_ID);
  assert.equal(await teams.ensure("caller-token"), TEST_TEAM_ID);
  // Existing membership is reused: the host never pre-reads or moves anyone,
  // the database returns the same team.
  assert.equal(stub.calls.length, 2);
});

test("an identity the database cannot enroll fails closed with one opaque reason", async () => {
  // 22023 absent/invalid email, 23505 normalized collision, 23514 bad mirror.
  for (const code of ["22023", "23505", "23514"]) {
    const stub = createFetchStub(() => ({
      status: 400,
      body: { code, message: "database detail must not escape" },
    }));
    const teams = createTeamService({ config, fetchImpl: stub.fetchImpl });

    await assert.rejects(teams.ensure("caller-token"), (error: unknown) => {
      assert.ok(error instanceof TeamEnrollmentError);
      assert.equal(error.reason, "identity", code);
      assert.equal(error.message.includes("database detail"), false, code);
      return true;
    });
  }
});

test("authorization and upstream failures are classified, not mistaken for identity", async () => {
  const cases: Array<[number, TeamEnrollmentFailure, unknown]> = [
    [401, "unauthorized", { message: "bad token" }],
    [403, "forbidden", { message: "denied" }],
    [500, "upstream", { message: "boom" }],
    [404, "upstream", { code: "PGRST202", message: "function missing" }],
    [400, "upstream", { code: "PGRST100", message: "bad request" }],
  ];
  for (const [status, reason, body] of cases) {
    const stub = createFetchStub(() => ({ status, body }));
    const teams = createTeamService({ config, fetchImpl: stub.fetchImpl });
    await assert.rejects(teams.ensure("caller-token"), (error: unknown) => {
      assert.ok(error instanceof TeamEnrollmentError);
      assert.equal(error.reason, reason, `${status}`);
      return true;
    });
  }
});

test("a useless success payload is an upstream failure, never an enrolled caller", async () => {
  for (const body of [null, {}, [], "", "   "]) {
    const stub = createFetchStub(() => ({ body }));
    const teams = createTeamService({ config, fetchImpl: stub.fetchImpl });
    await assert.rejects(teams.ensure("caller-token"), (error: unknown) => {
      assert.ok(error instanceof TeamEnrollmentError);
      assert.equal(error.reason, "upstream");
      return true;
    });
  }
});

test("a network failure is an upstream failure, not a crash", async () => {
  const teams = createTeamService({
    config,
    fetchImpl: (async () => {
      throw new Error("connection refused");
    }) as typeof fetch,
  });
  await assert.rejects(teams.ensure("caller-token"), (error: unknown) => {
    assert.ok(error instanceof TeamEnrollmentError);
    assert.equal(error.reason, "upstream");
    return true;
  });
});

test("team overview uses the caller token, fixed projections, and omits row extras", async () => {
  const stub = createFetchStub((url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/product_teams")) {
      return { body: [{ id: TEST_TEAM_ID, name: "Test", retired_at: null, private_field: "omit" }] };
    }
    if (parsed.pathname.endsWith("/product_team_memberships")) {
      return {
        body: [{ user_id: "member-id", role: "druzynowy", joined_at: "2026-12-25", left_at: null, email: "omit" }],
      };
    }
    if (parsed.pathname.endsWith("/product_team_invitations")) {
      return {
        body: [{
          id: "invite-id",
          invitee_id: "invitee-id",
          created_at: "2026-12-25",
          expires_at: "2027-01-08",
          accepted_at: null,
          revoked_at: null,
          email: "omit",
        }],
      };
    }
    return { status: 404, body: { message: "not found" } };
  });
  const teams = createTeamService({ config, fetchImpl: stub.fetchImpl });

  const overview = await teams.overview("caller-token");
  assert.equal(overview.teams[0]?.id, TEST_TEAM_ID);
  assert.equal(overview.members[0]?.user_id, "member-id");
  assert.equal(overview.invitations[0]?.invitee_id, "invitee-id");
  assert.equal(JSON.stringify(overview).includes("omit"), false);
  assert.equal(stub.calls.length, 3);
  for (const call of stub.calls) {
    assert.equal(call.init.method, "GET");
    assert.equal((call.init.headers as Record<string, string>).authorization, "Bearer caller-token");
    assert.match(call.url, /select=/);
    assert.match(call.url, /limit=100/);
  }
});

test("invitation actions use only the caller token and fixed database RPCs", async () => {
  const invitation = "55555555-5555-4555-8555-555555555555";
  const resultId = "66666666-6666-4666-8666-666666666666";
  const stub = createFetchStub((url, init) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    if (url.endsWith("/product_team_invite")) {
      assert.deepEqual(body, { p_email: "member@example.com" });
      return { body: JSON.stringify(resultId) };
    }
    assert.deepEqual(body, { p_invitation_id: invitation });
    if (url.endsWith("/product_team_accept_invitation")) return { body: JSON.stringify(TEST_TEAM_ID) };
    return { body: JSON.stringify("2026-12-25T17:00:00Z") };
  });
  const teams = createTeamService({ config, fetchImpl: stub.fetchImpl });

  assert.equal(await teams.invite("caller-token", " Member@Example.com "), resultId);
  assert.equal(await teams.acceptInvitation("caller-token", invitation), TEST_TEAM_ID);
  assert.equal(await teams.revokeInvitation("caller-token", invitation), "2026-12-25T17:00:00Z");
  assert.equal(await teams.resendInvitation("caller-token", invitation), "2026-12-25T17:00:00Z");
  assert.equal(stub.calls.length, 4);
  for (const call of stub.calls) {
    assert.equal(call.init.method, "POST");
    assert.equal((call.init.headers as Record<string, string>).authorization, "Bearer caller-token");
    assert.equal((call.init.headers as Record<string, string>).apikey, config.anonKey);
  }
  assert.equal(stub.calls.some((call) => String(call.init.body).includes("team_id")), false);
  assert.equal(stub.calls.some((call) => String(call.init.body).includes("user_id")), false);
});

test("invalid invitation inputs fail before PostgREST; denied and expired states stay opaque", async () => {
  const stub = createFetchStub(() => ({ status: 400, body: { code: "22023", message: "private database detail" } }));
  const teams = createTeamService({ config, fetchImpl: stub.fetchImpl });

  await assert.rejects(teams.invite("caller-token", "not-an-email"), /valid address/);
  await assert.rejects(teams.acceptInvitation("caller-token", "not-a-uuid"), /UUID/);
  assert.equal(stub.calls.length, 0);
  await assert.rejects(teams.acceptInvitation("caller-token", "55555555-5555-4555-8555-555555555555"), (error: unknown) => {
    assert.ok(error instanceof TeamActionError);
    assert.equal(error.reason, "invalid");
    assert.equal(error.message.includes("private database detail"), false);
    return true;
  });
});

test("non-leader invitation writes are denied by the authenticated database function", async () => {
  const stub = createFetchStub(() => ({ status: 403, body: { code: "42501", message: "not the leader" } }));
  const teams = createTeamService({ config, fetchImpl: stub.fetchImpl });
  await assert.rejects(teams.invite("member-token", "guest@example.com"), (error: unknown) => {
    assert.ok(error instanceof TeamActionError);
    assert.equal(error.reason, "denied");
    return true;
  });
});
