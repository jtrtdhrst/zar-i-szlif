import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createAuthenticator } from "../src/auth.ts";
import type { Config } from "../src/config.ts";
import { createApp } from "../src/http.ts";
import { createLogger } from "../src/logger.ts";
import { createSprawnoscRepository, InvalidArgumentError } from "../src/supabase.ts";
import { createPersonalTaskRepository, createTaskService } from "../src/tasks.ts";
import { createTeamTaskRepository, createTeamTaskService } from "../src/team-tasks.ts";
import { createTeamService } from "../src/teams.ts";
import {
  MauticActionForbiddenError,
  MauticContactAmbiguousError,
  MauticContactNotFoundError,
  MauticEmailConfirmationError,
  MauticUpstreamError,
  type MauticContactActionInput,
  type MauticContactActionResult,
  type MauticContactActionServiceContract,
} from "../src/mautic-contact-actions.ts";
import { createFetchStub, TEST_TEAM_ID, withTeamBootstrap } from "./helpers/postgrest.ts";
import { TEST_SECRET, TEST_USER_ID, validToken } from "./helpers/jwt.ts";

const config: Config = {
  port: 8080,
  publicOrigin: "https://mcp.zariszlif.pl",
  productWebOrigin: "https://panel.zariszlif.pl",
  supabaseUrl: "http://api-gw-r2gnunvpkqwmuew1tupbf7lx:8000",
  supabasePublicUrl: "https://supabase-staging.example.test",
  supabasePublicUrlSource: "explicit",
  supabaseAnonKey: "anon-key-for-tests",
  jwtSecret: TEST_SECRET,
  jwtIssuer: undefined,
  jwtLegacyIssuer: undefined,
  jwtLegacyIssuerUntil: undefined,
  jwksUrl: "https://supabase-staging.example.test/auth/v1/.well-known/jwks.json",
  resourceAudience: "https://mcp.zariszlif.pl/mcp",
  oauthClientIds: [],
  environment: "unit-test",
  teamTasksPocEnabled: false,
  logLevel: "debug",
  sourceCommit: "0123456789abcdef0123456789abcdef01234567",
};

const TOKEN = validToken();

function appliedResult(): MauticContactActionResult {
  return {
    ok: true,
    outcome: "applied",
    contactId: 7,
    tags: {
      requested: ["product-tag"],
      existing: ["existing"],
      added: ["product-tag"],
      observed: ["existing", "product-tag"],
      status: "applied",
    },
    points: {
      requested: 5,
      before: 10,
      observedAfter: 15,
      status: "applied",
    },
    reconciliationRequired: false,
    message: "Tags and points were applied and read back from Mautic.",
  };
}

function uncertainResult(): MauticContactActionResult {
  return {
    ok: false,
    outcome: "uncertain",
    contactId: 7,
    tags: { requested: [], existing: [], added: [], observed: [], status: "not_requested" },
    points: { requested: 5, before: 10, observedAfter: null, status: "uncertain" },
    reconciliationRequired: true,
    message: "The Mautic points write has an uncertain outcome; reconcile in native Mautic point history before retrying.",
  };
}

interface ApplyCall {
  accessToken: string;
  actor: { sub: string };
  input: MauticContactActionInput;
}

function makeFakeService(overrides: Partial<MauticContactActionServiceContract> = {}): {
  service: MauticContactActionServiceContract;
  calls: ApplyCall[];
} {
  const calls: ApplyCall[] = [];
  const base: MauticContactActionServiceContract = {
    async apply(accessToken, actor, input) {
      calls.push({ accessToken, actor, input });
      return appliedResult();
    },
    ...overrides,
  };
  return { service: base, calls };
}

async function withApp(
  mauticContactActions: MauticContactActionServiceContract | undefined,
  run: (harness: { origin: string; logs: string[] }) => Promise<void>,
): Promise<void> {
  const stub = createFetchStub(withTeamBootstrap(function () { return { body: [] }; }, function () { return { body: JSON.stringify(TEST_TEAM_ID) }; }));
  const logs: string[] = [];
  const app = createApp({
    config,
    logger: createLogger("debug", function (line: string) { logs.push(line); }),
    authenticate: createAuthenticator({ secret: TEST_SECRET }),
    repository: createSprawnoscRepository({
      config: { url: config.supabaseUrl, anonKey: config.supabaseAnonKey },
      fetchImpl: stub.fetchImpl,
    }),
    tasks: createTaskService(
      createPersonalTaskRepository({
        config: { url: config.supabaseUrl, anonKey: config.supabaseAnonKey },
        fetchImpl: stub.fetchImpl,
      }),
    ),
    teamTasks: createTeamTaskService(
      createTeamTaskRepository({
        config: { url: config.supabaseUrl, anonKey: config.supabaseAnonKey },
        fetchImpl: stub.fetchImpl,
      }),
    ),
    teams: createTeamService({
      config: { url: config.supabaseUrl, anonKey: config.supabaseAnonKey },
      fetchImpl: stub.fetchImpl,
    }),
    googleIntegration: undefined,
    mauticContactActions,
  });
  await new Promise<void>(function (resolve) { app.listen(0, "127.0.0.1", resolve); });
  const { port } = app.address() as AddressInfo;
  try {
    await run({ origin: "http://127.0.0.1:" + port, logs });
  } finally {
    await new Promise<void>(function (resolve) { app.close(function () { resolve(); }); });
  }
}

function headers(token = TOKEN): Record<string, string> {
  return { authorization: "Bearer " + token, "content-type": "application/json" };
}

test("Mautic action routes require auth, exact Product Web CORS and fail closed without config", async function () {
  await withApp(undefined, async function ({ origin }) {
    const missingAuth = await fetch(origin + "/api/integrations/mautic/contact-action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tags: ["product-tag"] }),
    });
    assert.equal(missingAuth.status, 401);

    const wrongAuth = await fetch(origin + "/api/integrations/mautic/contact-action", {
      method: "POST",
      headers: headers("not-a-valid-token"),
      body: JSON.stringify({ tags: ["product-tag"] }),
    });
    assert.equal(wrongAuth.status, 401);

    const unavailable = await fetch(origin + "/api/integrations/mautic/contact-action", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ tags: ["product-tag"] }),
    });
    assert.equal(unavailable.status, 503);
    assert.deepEqual(await unavailable.json(), { error: "mautic_action_unavailable" });

    const preflight = await fetch(origin + "/api/integrations/mautic/contact-action", {
      method: "OPTIONS",
      headers: {
        origin: "https://panel.zariszlif.pl",
        "access-control-request-method": "POST",
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "https://panel.zariszlif.pl");

    const foreign = await fetch(origin + "/api/integrations/mautic/contact-action", {
      method: "POST",
      headers: { origin: "https://evil.example", ...headers() },
      body: JSON.stringify({ tags: ["product-tag"] }),
    });
    assert.equal(foreign.status, 403);
    assert.deepEqual(await foreign.json(), { error: "origin_not_allowed" });
  });
});

test("Mautic action route calls the owner-scoped service with verified subject and ignores client contact selectors", async function () {
  const { service, calls } = makeFakeService();
  await withApp(service, async function ({ origin }) {
    const response = await fetch(origin + "/api/integrations/mautic/contact-action", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({
        tags: ["product-tag"],
        points: 5,
        contactId: 999,
        email: "other@example.com",
      }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), appliedResult());
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.accessToken, TOKEN);
    assert.equal(calls[0]!.actor.sub, TEST_USER_ID);
    assert.deepEqual(calls[0]!.input, { tags: ["product-tag"], points: 5 });

    const wrongMethod = await fetch(origin + "/api/integrations/mautic/contact-action", {
      method: "GET",
      headers: headers(),
    });
    assert.equal(wrongMethod.status, 405);

    const invalidInput = await fetch(origin + "/api/integrations/mautic/contact-action", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ tags: ["product-tag"], points: "five" }),
    });
    assert.equal(invalidInput.status, 400);
    assert.deepEqual(await invalidInput.json(), { error: "invalid_request", message: "points must be a number" });
    assert.equal(calls.length, 1);
  });
});

test("Mautic action maps denied, confirmation, scope and upstream failures without leaking provider text", async function () {
  const cases: Array<{ error: Error; status: number; body: Record<string, unknown> }> = [
    {
      error: new MauticActionForbiddenError("provider detail must not leak"),
      status: 403,
      body: { error: "mautic_action_forbidden" },
    },
    {
      error: new MauticEmailConfirmationError("provider detail must not leak"),
      status: 403,
      body: { error: "email_confirmation_required" },
    },
    {
      error: new MauticContactNotFoundError("provider detail must not leak"),
      status: 404,
      body: { error: "mautic_contact_not_found" },
    },
    {
      error: new MauticContactAmbiguousError("provider detail must not leak"),
      status: 409,
      body: { error: "mautic_contact_ambiguous" },
    },
    {
      error: new MauticUpstreamError(503, true, "provider detail must not leak"),
      status: 502,
      body: { error: "mautic_upstream_error", retryable: true },
    },
    {
      error: new InvalidArgumentError("provider detail must not leak"),
      status: 400,
      body: { error: "invalid_request", message: "provider detail must not leak" },
    },
  ];
  for (const item of cases) {
    const { service } = makeFakeService({
      async apply() {
        throw item.error;
      },
    });
    await withApp(service, async function ({ origin, logs }) {
      const response = await fetch(origin + "/api/integrations/mautic/contact-action", {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ tags: ["product-tag"], points: 5 }),
      });
      assert.equal(response.status, item.status, item.error.name);
      const text = await response.text();
      assert.deepEqual(JSON.parse(text), item.body, item.error.name);
      if (item.error.name !== "InvalidArgumentError") {
        assert.equal(text.includes("provider detail"), false, item.error.name);
        assert.equal(logs.join("\n").includes("provider detail"), false, item.error.name);
      }
    });
  }
});

test("Mautic action returns an explicit uncertain outcome for additive write reconciliation", async function () {
  const { service } = makeFakeService({
    async apply() {
      return uncertainResult();
    },
  });
  await withApp(service, async function ({ origin }) {
    const response = await fetch(origin + "/api/integrations/mautic/contact-action", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ points: 5 }),
    });
    assert.equal(response.status, 200);
    const body = await response.json() as MauticContactActionResult;
    assert.equal(body.ok, false);
    assert.equal(body.outcome, "uncertain");
    assert.equal(body.reconciliationRequired, true);
    assert.equal(body.points.status, "uncertain");
  });
});