import test from "node:test";
import assert from "node:assert/strict";
import {
  createTeamService,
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
