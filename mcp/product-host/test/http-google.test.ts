import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createAuthenticator } from "../src/auth.ts";
import type { Config } from "../src/config.ts";
import { createApp } from "../src/http.ts";
import { createLogger } from "../src/logger.ts";
import { createSprawnoscRepository } from "../src/supabase.ts";
import { createPersonalTaskRepository, createTaskService } from "../src/tasks.ts";
import { createTeamTaskRepository, createTeamTaskService } from "../src/team-tasks.ts";
import { createTeamService } from "../src/teams.ts";
import {
  GoogleIdempotencyConflictError,
  GoogleReconnectRequiredError,
  GoogleUpstreamError,
  type GoogleIntegrationService,
} from "../src/google-integrations.ts";
import { InvalidArgumentError } from "../src/supabase.ts";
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

function makeFakeService(overrides: Partial<GoogleIntegrationService> = {}): {
  service: GoogleIntegrationService;
  calls: Array<{ name: string; args: unknown[] }>;
} {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const base: GoogleIntegrationService = {
    configured: true,
    async status(...args) {
      calls.push({ name: "status", args });
      return {
        configured: true,
        connected: true,
        status: "connected",
        googleEmail: "scout@example.com",
        timeZone: "Europe/Warsaw",
        calendarReady: true,
        taskListReady: true,
      };
    },
    async startConnect(...args) {
      calls.push({ name: "startConnect", args });
      return { authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?x=1", expiresInSeconds: 600 };
    },
    async completeConnect(...args) {
      calls.push({ name: "completeConnect", args });
      return {
        configured: true,
        connected: true,
        status: "connected",
        googleEmail: "scout@example.com",
        timeZone: "Europe/Warsaw",
        calendarReady: true,
        taskListReady: true,
      };
    },
    async disconnect(...args) {
      calls.push({ name: "disconnect", args });
      return { connected: false };
    },
    async createCalendarEvent(...args) {
      calls.push({ name: "createCalendarEvent", args });
      return {
        event: {
          provider: "google_calendar",
          id: "app123",
          title: "Zbiórka",
          description: null,
          location: null,
          start: "2026-12-27T16:00:00+01:00",
          end: "2026-12-27T18:00:00+01:00",
          timeZone: "Europe/Warsaw",
          htmlLink: null,
          status: "confirmed",
        },
        replayed: false,
      };
    },
    async createTask(...args) {
      calls.push({ name: "createTask", args });
      return {
        task: {
          provider: "google_tasks",
          id: "task-1",
          title: "Zabierz latarkę",
          notes: null,
          due: null,
          status: "needsAction",
          selfLink: null,
          updated: null,
        },
        replayed: false,
      };
    },
    ...overrides,
  };
  return { service: base, calls };
}

async function withApp(
  googleIntegration: GoogleIntegrationService | undefined,
  run: (harness: { origin: string; logs: string[]; googleCalls: Array<{ url: string; init: RequestInit }> }) => Promise<void>,
): Promise<void> {
  const stub = createFetchStub(withTeamBootstrap(() => ({ body: [] }), () => ({ body: JSON.stringify(TEST_TEAM_ID) })));
  const logs: string[] = [];
  const app = createApp({
    config,
    logger: createLogger("debug", (line) => logs.push(line)),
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
    googleIntegration,
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  const { port } = app.address() as AddressInfo;
  try {
    await run({ origin: `http://127.0.0.1:${port}`, logs, googleCalls: stub.calls });
  } finally {
    await new Promise<void>((resolve) => app.close(() => resolve()));
  }
}

function headers(token = TOKEN): Record<string, string> {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

test("Google integration routes require auth, expose CORS only to Product Web and fail closed when unconfigured", async () => {
  await withApp(undefined, async ({ origin, googleCalls }) => {
    const unauthorized = await fetch(`${origin}/api/integrations/google/status`);
    assert.equal(unauthorized.status, 401);
    assert.equal(googleCalls.filter((call) => !call.url.includes("product_team_bootstrap")).length, 0);

    const status = await fetch(`${origin}/api/integrations/google/status`, { headers: headers() });
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), {
      configured: false,
      connected: false,
      status: "unavailable",
      googleEmail: null,
      timeZone: null,
      calendarReady: false,
      taskListReady: false,
    });

    const connect = await fetch(`${origin}/api/integrations/google/connect`, {
      method: "POST",
      headers: headers(),
      body: "{}",
    });
    assert.equal(connect.status, 503);
    assert.deepEqual(await connect.json(), { error: "google_integration_unavailable" });

    const preflight = await fetch(`${origin}/api/integrations/google/tasks`, {
      method: "OPTIONS",
      headers: {
        origin: "https://panel.zariszlif.pl",
        "access-control-request-method": "POST",
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "https://panel.zariszlif.pl");

    const foreign = await fetch(`${origin}/api/integrations/google/status`, {
      headers: { origin: "https://evil.example", ...headers() },
    });
    assert.equal(foreign.status, 403);
    assert.deepEqual(await foreign.json(), { error: "origin_not_allowed" });
  });
});

test("Google integration HTTP routes call the owner-scoped service with the verified subject", async () => {
  const { service, calls } = makeFakeService();
  await withApp(service, async ({ origin }) => {
    const status = await fetch(`${origin}/api/integrations/google/status`, { headers: headers() });
    assert.equal(status.status, 200);
    assert.equal((await status.json() as { googleEmail: string }).googleEmail, "scout@example.com");

    const connect = await fetch(`${origin}/api/integrations/google/connect`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ timeZone: "Europe/Warsaw" }),
    });
    assert.equal(connect.status, 200);
    assert.equal(calls.at(-1)?.name, "startConnect");
    assert.deepEqual(calls.at(-1)?.args, [TEST_USER_ID, { timeZone: "Europe/Warsaw" }]);

    const complete = await fetch(`${origin}/api/integrations/google/complete`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ code: "auth-code-ok", state: "sealed-state" }),
    });
    assert.equal(complete.status, 200);
    assert.equal(calls.at(-1)?.name, "completeConnect");
    assert.equal((calls.at(-1)?.args as unknown[])[0], TOKEN);
    assert.deepEqual((calls.at(-1)?.args as unknown[]).slice(1), [
      TEST_USER_ID,
      { code: "auth-code-ok", state: "sealed-state" },
    ]);

    const event = await fetch(`${origin}/api/integrations/google/calendar/events`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({
        title: "Zbiórka",
        description: null,
        location: "Harcówka",
        start: "2026-12-27T16:00:00+01:00",
        end: "2026-12-27T18:00:00+01:00",
        timeZone: "Europe/Warsaw",
        idempotencyKey: "event-key-0001",
      }),
    });
    assert.equal(event.status, 201);
    assert.equal(calls.at(-1)?.name, "createCalendarEvent");
    assert.equal((calls.at(-1)?.args as unknown[])[1], TEST_USER_ID);

    const task = await fetch(`${origin}/api/integrations/google/tasks`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({
        title: "Zabierz latarkę",
        notes: null,
        due: null,
        idempotencyKey: "task-key-0001",
      }),
    });
    assert.equal(task.status, 201);
    assert.equal(calls.at(-1)?.name, "createTask");
    assert.equal((calls.at(-1)?.args as unknown[])[1], TEST_USER_ID);

    const disconnect = await fetch(`${origin}/api/integrations/google/disconnect`, {
      method: "POST",
      headers: headers(),
      body: "{}",
    });
    assert.equal(disconnect.status, 200);
    assert.equal(calls.at(-1)?.name, "disconnect");
    assert.deepEqual(calls.at(-1)?.args, [TOKEN, TEST_USER_ID]);
  });
});

test("Google integration errors map to safe client codes without leaking provider text", async () => {
  const cases: Array<{ error: Error; status: number; body: Record<string, unknown> }> = [
    {
      error: new InvalidArgumentError("invalid timeZone"),
      status: 400,
      body: { error: "invalid_request", message: "invalid timeZone" },
    },
    {
      error: new GoogleReconnectRequiredError("provider detail must not leak"),
      status: 409,
      body: { error: "google_reconnect_required" },
    },
    {
      error: new GoogleIdempotencyConflictError("provider detail must not leak"),
      status: 409,
      body: { error: "idempotency_conflict" },
    },
    {
      error: new GoogleUpstreamError(503, true, "provider detail must not leak"),
      status: 502,
      body: { error: "google_upstream_error", retryable: true },
    },
  ];
  for (const item of cases) {
    const { service } = makeFakeService({
      async createTask() {
        throw item.error;
      },
    });
    await withApp(service, async ({ origin, logs }) => {
      const response = await fetch(`${origin}/api/integrations/google/tasks`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ title: "x", idempotencyKey: "task-key-0001" }),
      });
      assert.equal(response.status, item.status, item.error.name);
      const text = await response.text();
      assert.deepEqual(JSON.parse(text), item.body, item.error.name);
      assert.equal(text.includes("provider detail"), false, item.error.name);
      assert.equal(logs.join("\n").includes("provider detail"), false, item.error.name);
    });
  }
});
