import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ConfigError, loadConfig } from "../src/config.ts";
import {
  GOOGLE_SCOPES,
  GOOGLE_TOKEN_URL,
  GoogleIdempotencyConflictError,
  GoogleNotConnectedError,
  GoogleReconnectRequiredError,
  GoogleUpstreamError,
  decryptTokenBundle,
  encryptTokenBundle,
  googleCalendarEventId,
  createGoogleIntegrationService,
} from "../src/google-integrations.ts";
import { InvalidArgumentError } from "../src/supabase.ts";

const BASE_ENV: NodeJS.ProcessEnv = {
  SUPABASE_URL: "http://api-gw-r2gnunvpkqwmuew1tupbf7lx:8000",
  SUPABASE_ANON_KEY: "anon-key-for-tests",
  SUPABASE_JWT_SECRET: "jwt-secret-for-tests",
};
const TOKEN_KEY_B64 = Buffer.alloc(32, 7).toString("base64url");
const GOOGLE_CONFIG = {
  clientId: "google-integration-client-id",
  clientSecret: "google-integration-client-secret",
  redirectUri: "https://panel.zariszlif.pl/integrations/google/callback/",
  tokenKey: Buffer.alloc(32, 7),
};
const SUPABASE = { url: "https://supabase.example.test", anonKey: "anon-key-for-tests" };
const TOKEN_A = "supabase-token-a";
const TOKEN_B = "supabase-token-b";
const OWNER_A = "8f1c2b3a-4d5e-4f60-9a7b-1c2d3e4f5a6b";
const OWNER_B = "11111111-2222-4333-8444-555555555555";
const FIXED_NOW = Date.parse("2026-12-24T12:00:00Z");
const CANONICAL_GOOGLE_SCOPES = GOOGLE_SCOPES.map((scope) =>
  scope === "email" ? "https://www.googleapis.com/auth/userinfo.email" : scope,
);

function flipEnvelopePart(envelope: string, partIndex: number): string {
  const parts = envelope.split(".");
  const bytes = Buffer.from(parts[partIndex] ?? "", "base64url");
  bytes[0] = (bytes[0] ?? 0) ^ 0x01;
  parts[partIndex] = bytes.toString("base64url");
  return parts.join(".");
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function headerMap(init: RequestInit): Record<string, string> {
  return (init.headers ?? {}) as Record<string, string>;
}

function bodyObject(init: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
}

function ownerFromSupabase(request: RequestInit): string | null {
  const auth = headerMap(request).authorization ?? "";
  if (auth === `Bearer ${TOKEN_A}`) return "owner-a";
  if (auth === `Bearer ${TOKEN_B}`) return "owner-b";
  return null;
}

function createGoogleFixture() {
  const integrations = new Map<string, Record<string, unknown>>();
  const writes = new Map<string, Record<string, unknown>>();
  const calendars = new Map<string, Record<string, unknown>>();
  const events = new Map<string, Record<string, unknown>>();
  const taskLists = new Map<string, Record<string, unknown>>();
  const tasks = new Map<string, Record<string, unknown>>();
  const tokenCalls: Array<{ grant: string; body: URLSearchParams }> = [];
  const revokedTokens: string[] = [];
  const createdEventBodies: Array<Record<string, unknown>> = [];
  const createdTaskBodies: Array<Record<string, unknown>> = [];
  const googleCalls: Array<{ url: string; method: string; body: unknown }> = [];
  let calendarCounter = 0;
  let listCounter = 0;
  let eventCounter = 0;
  let taskCounter = 0;
  let refreshCounter = 0;
  let calendarsCreated = 0;
  let taskListsCreated = 0;
  let calendarEventsCreated = 0;
  let tasksCreated = 0;
  let tokenValidGrant = true;
  let invalidGrant = false;
  let failRevokeStatus = 0;
  let eventFailures: number[] = [];
  let taskFailures: number[] = [];
  let eventAttempts = 0;
  let taskAttempts = 0;

  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const method = String(init.method ?? "GET").toUpperCase();

    if (url.hostname === "supabase.example.test") {
      const owner = ownerFromSupabase(init);
      if (!owner) return jsonResponse(401, { message: "unauthorized" });
      const query = url.searchParams;
      if (url.pathname === "/rest/v1/google_integrations") {
        if (method === "GET") {
          const row = integrations.get(owner);
          return jsonResponse(200, row ? [row] : []);
        }
        if (method === "POST") {
          const body = bodyObject(init);
          const existing = integrations.get(owner);
          const row = {
            owner_id: owner,
            ...(existing ?? {
              connected_at: "2026-12-24T12:00:00.000Z",
            }),
            ...body,
            updated_at: "2026-12-24T12:00:00.000Z",
          };
          integrations.set(owner, row);
          return jsonResponse(201, [row]);
        }
        if (method === "PATCH") {
          const row = integrations.get(owner);
          if (!row) return jsonResponse(200, []);
          Object.assign(row, bodyObject(init), { updated_at: "2026-12-24T12:00:00.000Z" });
          return jsonResponse(200, [row]);
        }
        if (method === "DELETE") {
          integrations.delete(owner);
          return jsonResponse(204, null);
        }
      }
      if (url.pathname === "/rest/v1/google_integration_writes") {
        const kind = query.get("kind")?.replace(/^eq\./, "");
        const key = query.get("idempotency_key")?.replace(/^eq\./, "");
        const findKey = () => [...writes.keys()].find((entry) => entry.startsWith(`${owner}|`) && (!kind || entry.startsWith(`${owner}|${kind}|`)) && (!key || entry.endsWith(`|${key}`)));
        if (method === "GET") {
          const found = findKey();
          return jsonResponse(200, found ? [writes.get(found)!] : []);
        }
        if (method === "POST") {
          const body = bodyObject(init);
          const writeKey = `${owner}|${String(body.kind)}|${String(body.idempotency_key)}`;
          if (writes.has(writeKey)) {
            return jsonResponse(409, { code: "23505", message: "duplicate key value violates unique constraint" });
          }
          const row = {
            owner_id: owner,
            kind: body.kind,
            idempotency_key: body.idempotency_key,
            request_hash: body.request_hash,
            state: body.state,
            provider_id: null,
            result: null,
            created_at: "2026-12-24T12:00:00.000Z",
            updated_at: "2026-12-24T12:00:00.000Z",
          };
          writes.set(writeKey, row);
          return jsonResponse(201, [row]);
        }
        if (method === "PATCH") {
          const found = findKey();
          if (!found) return jsonResponse(200, []);
          const row = writes.get(found)!;
          Object.assign(row, bodyObject(init), { updated_at: "2026-12-24T12:00:00.000Z" });
          return jsonResponse(200, [row]);
        }
        if (method === "DELETE") {
          const found = findKey();
          if (found) writes.delete(found);
          return jsonResponse(204, null);
        }
      }
      return jsonResponse(404, { message: "not found" });
    }

    if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/token") {
      const params = new URLSearchParams(String(init.body ?? ""));
      const grant = params.get("grant_type") ?? "";
      tokenCalls.push({ grant, body: params });
      if (grant === "authorization_code") {
        if (!tokenValidGrant || params.get("code") !== "auth-code-ok") {
          return jsonResponse(400, { error: "invalid_grant" });
        }
        if (params.get("client_id") !== GOOGLE_CONFIG.clientId || params.get("client_secret") !== GOOGLE_CONFIG.clientSecret) {
          return jsonResponse(401, { error: "invalid_client" });
        }
        return jsonResponse(200, {
          access_token: "google-access-1",
          refresh_token: "google-refresh-1",
          expires_in: 3600,
          scope: CANONICAL_GOOGLE_SCOPES.join(" "),
          token_type: "Bearer",
        });
      }
      if (grant === "refresh_token") {
        if (invalidGrant) return jsonResponse(400, { error: "invalid_grant" });
        refreshCounter += 1;
        return jsonResponse(200, {
          access_token: `google-access-refreshed-${refreshCounter}`,
          expires_in: 3600,
          scope: CANONICAL_GOOGLE_SCOPES.join(" "),
          token_type: "Bearer",
        });
      }
      return jsonResponse(400, { error: "unsupported_grant_type" });
    }

    if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/revoke") {
      const params = new URLSearchParams(String(init.body ?? ""));
      revokedTokens.push(params.get("token") ?? "");
      if (failRevokeStatus > 0) return jsonResponse(failRevokeStatus, { error: "revoke_failed" });
      return jsonResponse(200, {});
    }

    if (url.hostname === "openidconnect.googleapis.com" && url.pathname === "/v1/userinfo") {
      const auth = headerMap(init).authorization ?? "";
      if (!auth.startsWith("Bearer google-access-")) return jsonResponse(401, { error: "invalid_token" });
      return jsonResponse(200, { sub: "google-sub-a", email: "scout@example.com" });
    }

    if (url.hostname === "www.googleapis.com" && url.pathname.startsWith("/calendar/v3/")) {
      googleCalls.push({ url: url.href, method, body: init.body ? bodyObject(init) : null });
      const auth = headerMap(init).authorization ?? "";
      if (!auth.startsWith("Bearer google-access-")) return jsonResponse(401, { error: { code: 401, message: "unauthorized" } });
      const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      // calendar, v3, calendars, [calendarId], [events], [eventId]
      if (parts[2] === "calendars" && parts.length === 3) {
        if (method === "POST") {
          calendarCounter += 1;
          calendarsCreated += 1;
          const id = `calendar-${calendarCounter}`;
          const body = bodyObject(init);
          const calendar = { id, summary: body.summary, timeZone: body.timeZone };
          calendars.set(id, calendar);
          return jsonResponse(200, calendar);
        }
      }
      const calendarId = parts[3];
      if (calendarId && !calendars.has(calendarId)) {
        return jsonResponse(404, { error: { code: 404, message: "not found" } });
      }
      if (parts.length === 4 && method === "GET") {
        return jsonResponse(200, calendars.get(calendarId!)!);
      }
      if (parts.length === 5 && parts[4] === "events" && method === "POST") {
        eventAttempts += 1;
        const failure = eventFailures.shift();
        if (failure !== undefined) {
          return jsonResponse(failure, { error: { code: failure, message: "injected failure" } });
        }
        const body = bodyObject(init);
        const id = String(body.id ?? "");
        if (events.has(id)) return jsonResponse(409, { error: { code: 409, message: "duplicate" } });
        calendarEventsCreated += 1;
        createdEventBodies.push(body);
        eventCounter += 1;
        const event = {
          id,
          summary: body.summary,
          description: body.description,
          location: body.location,
          start: body.start,
          end: body.end,
          htmlLink: `https://www.google.com/calendar/event?eid=${eventCounter}`,
          status: "confirmed",
        };
        events.set(id, event);
        return jsonResponse(200, event);
      }
      if (parts.length === 6 && parts[4] === "events" && method === "GET") {
        const event = events.get(parts[5]!);
        return event ? jsonResponse(200, event) : jsonResponse(404, { error: { code: 404, message: "not found" } });
      }
      return jsonResponse(404, { error: { code: 404, message: "not found" } });
    }

    if (url.hostname === "tasks.googleapis.com" && url.pathname.startsWith("/tasks/v1/")) {
      googleCalls.push({ url: url.href, method, body: init.body ? bodyObject(init) : null });
      const auth = headerMap(init).authorization ?? "";
      if (!auth.startsWith("Bearer google-access-")) return jsonResponse(401, { error: { code: 401, message: "unauthorized" } });
      const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      // tasks, v1, users, @me, lists, [listId], tasks
      if (parts[2] === "users" && parts[3] === "@me" && parts[4] === "lists") {
        if (parts.length === 5 && method === "GET") {
          return jsonResponse(200, { items: [...taskLists.values()] });
        }
        if (parts.length === 5 && method === "POST") {
          listCounter += 1;
          taskListsCreated += 1;
          const id = `tasklist-${listCounter}`;
          const body = bodyObject(init);
          const list = { id, title: body.title };
          taskLists.set(id, list);
          return jsonResponse(200, list);
        }
        const listId = parts[5];
        if (listId && !taskLists.has(listId)) {
          return jsonResponse(404, { error: { code: 404, message: "not found" } });
        }
        if (parts.length === 6 && method === "GET") return jsonResponse(200, taskLists.get(listId!)!);
      }
      if (parts[2] === "lists" && parts[4] === "tasks" && method === "POST") {
        const listId = parts[3];
        if (!listId || !taskLists.has(listId)) return jsonResponse(404, { error: { code: 404, message: "not found" } });
        taskAttempts += 1;
        const failure = taskFailures.shift();
        if (failure !== undefined) {
          return jsonResponse(failure, { error: { code: failure, message: "injected failure" } });
        }
        const body = bodyObject(init);
        tasksCreated += 1;
        createdTaskBodies.push(body);
        taskCounter += 1;
        const task = {
          id: `task-${taskCounter}`,
          title: body.title,
          notes: body.notes,
          due: body.due,
          status: "needsAction",
          selfLink: `https://www.googleapis.com/tasks/v1/lists/${listId}/tasks/task-${taskCounter}`,
          updated: "2026-12-24T12:00:00.000Z",
        };
        tasks.set(task.id, task);
        return jsonResponse(200, task);
      }
      return jsonResponse(404, { error: { code: 404, message: "not found" } });
    }

    return jsonResponse(404, { error: "unexpected fixture URL" });
  }) as typeof fetch;

  return {
    fetchImpl,
    integrations,
    writes,
    tokenCalls,
    revokedTokens,
    createdEventBodies,
    createdTaskBodies,
    googleCalls,
    get calendarsCreated() { return calendarsCreated; },
    get taskListsCreated() { return taskListsCreated; },
    get calendarEventsCreated() { return calendarEventsCreated; },
    get tasksCreated() { return tasksCreated; },
    get eventAttempts() { return eventAttempts; },
    get taskAttempts() { return taskAttempts; },
    get refreshCalls() { return refreshCounter; },
    set tokenValidGrant(value: boolean) { tokenValidGrant = value; },
    set invalidGrant(value: boolean) { invalidGrant = value; },
    set failRevokeStatus(value: number) { failRevokeStatus = value; },
    set eventFailures(values: number[]) { eventFailures = values; },
    set taskFailures(values: number[]) { taskFailures = values; },
  };
}

function createService(
  fixture: ReturnType<typeof createGoogleFixture>,
  options: { now?: () => number; sleep?: (ms: number) => Promise<void>; retryBaseMs?: number } = {},
) {
  return createGoogleIntegrationService({
    config: GOOGLE_CONFIG,
    supabase: SUPABASE,
    fetchImpl: fixture.fetchImpl,
    timeoutMs: 1_000,
    now: options.now ?? (() => FIXED_NOW),
    sleep: options.sleep ?? (async () => {}),
    retryBaseMs: options.retryBaseMs ?? 0,
    maxAttempts: 3,
  });
}

async function connect(fixture: ReturnType<typeof createGoogleFixture>, service = createService(fixture)) {
  const started = await service.startConnect(OWNER_A, { timeZone: "Europe/Warsaw" });
  const state = new URL(started.authorizationUrl).searchParams.get("state") ?? "";
  await service.completeConnect(TOKEN_A, OWNER_A, { code: "auth-code-ok", state });
  return service;
}

test("Google OAuth start uses least scopes, PKCE, offline access and an opaque state", async () => {
  const fixture = createGoogleFixture();
  const service = createService(fixture);
  const started = await service.startConnect(OWNER_A, { timeZone: "Europe/Warsaw" });
  const url = new URL(started.authorizationUrl);
  assert.equal(url.origin, "https://accounts.google.com");
  assert.equal(url.pathname, "/o/oauth2/v2/auth");
  assert.equal(url.searchParams.get("client_id"), GOOGLE_CONFIG.clientId);
  assert.equal(url.searchParams.get("redirect_uri"), GOOGLE_CONFIG.redirectUri);
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("access_type"), "offline");
  assert.equal(url.searchParams.get("prompt"), "consent");
  assert.equal(url.searchParams.get("include_granted_scopes"), "false");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.match(url.searchParams.get("code_challenge") ?? "", /^[A-Za-z0-9_-]{43}$/);
  const scopes = (url.searchParams.get("scope") ?? "").split(" ");
  assert.deepEqual(scopes, [...GOOGLE_SCOPES]);
  assert.equal((scopes as string[]).includes("https://www.googleapis.com/auth/calendar"), false);
  assert.equal((scopes as string[]).includes("https://www.googleapis.com/auth/calendar.events"), false);
  assert.equal((scopes as string[]).includes("https://www.googleapis.com/auth/drive.file"), false);
  const state = url.searchParams.get("state") ?? "";
  assert.ok(state.length > 40);
  assert.equal(state.includes("owner-a"), false);
  assert.equal(started.authorizationUrl.includes(GOOGLE_CONFIG.clientSecret), false);
  assert.equal(started.authorizationUrl.includes(TOKEN_KEY_B64), false);
});

test("completeConnect stores encrypted tokens, creates one calendar and task list, and reuses both on reconnect", async () => {
  const fixture = createGoogleFixture();
  const service = createService(fixture);
  const started = await service.startConnect(OWNER_A, { timeZone: "Europe/Warsaw" });
  const state = new URL(started.authorizationUrl).searchParams.get("state") ?? "";
  const status = await service.completeConnect(TOKEN_A, OWNER_A, { code: "auth-code-ok", state });
  assert.equal(status.connected, true);
  assert.equal(status.status, "connected");
  assert.equal(status.googleEmail, "scout@example.com");
  assert.equal(status.calendarReady, true);
  assert.equal(status.taskListReady, true);
  assert.equal(fixture.calendarsCreated, 1);
  assert.equal(fixture.taskListsCreated, 1);

  const row = fixture.integrations.get("owner-a")!;
  assert.equal(row.status, "connected");
  assert.equal(row.calendar_id, "calendar-1");
  assert.equal(row.tasklist_id, "tasklist-1");
  assert.equal(row.google_sub, "google-sub-a");
  assert.equal(String(row.scopes).includes("email"), true);
  assert.equal(String(row.scopes).includes("https://www.googleapis.com/auth/calendar.app.created"), true);
  assert.equal(String(row.scopes).includes("https://www.googleapis.com/auth/tasks"), true);
  const ciphertext = String(row.token_ciphertext);
  assert.equal(ciphertext.includes("google-access-1"), false);
  assert.equal(ciphertext.includes("google-refresh-1"), false);
  assert.equal(decryptTokenBundle(GOOGLE_CONFIG.tokenKey, OWNER_A, ciphertext)?.refreshToken, "google-refresh-1");
  assert.equal(decryptTokenBundle(GOOGLE_CONFIG.tokenKey, OWNER_B, ciphertext), null);

  const tokenCall = fixture.tokenCalls[0]!;
  assert.equal(tokenCall.grant, "authorization_code");
  assert.equal(tokenCall.body.get("code_verifier")?.length, 43);
  assert.equal(fixture.createdEventBodies.length, 0);
  assert.equal(fixture.createdTaskBodies.length, 0);

  // Reconnect: the stored calendar/list ids are checked and reused, so no
  // duplicate calendar or task list is created.
  const second = await service.startConnect(OWNER_A, { timeZone: "Europe/Warsaw" });
  const secondState = new URL(second.authorizationUrl).searchParams.get("state") ?? "";
  await service.completeConnect(TOKEN_A, OWNER_A, { code: "auth-code-ok", state: secondState });
  assert.equal(fixture.calendarsCreated, 1);
  assert.equal(fixture.taskListsCreated, 1);
  assert.equal(fixture.integrations.get("owner-a")?.calendar_id, "calendar-1");
  assert.equal(fixture.integrations.get("owner-a")?.tasklist_id, "tasklist-1");
});

test("completeConnect rejects a state bound to another user, tampering and expiry before token exchange", async () => {
  const fixture = createGoogleFixture();
  let clock = FIXED_NOW;
  const service = createService(fixture, { now: () => clock });
  const started = await service.startConnect(OWNER_A, { timeZone: "Europe/Warsaw" });
  const state = new URL(started.authorizationUrl).searchParams.get("state") ?? "";
  const before = fixture.tokenCalls.length;

  await assert.rejects(
    service.completeConnect(TOKEN_B, OWNER_B, { code: "auth-code-ok", state }),
    (error: unknown) => error instanceof InvalidArgumentError,
  );
  await assert.rejects(
    service.completeConnect(TOKEN_A, OWNER_A, { code: "auth-code-ok", state: `${state}x` }),
    (error: unknown) => error instanceof InvalidArgumentError,
  );
  clock += 10 * 60 * 1000 + 1;
  await assert.rejects(
    service.completeConnect(TOKEN_A, OWNER_A, { code: "auth-code-ok", state }),
    (error: unknown) => error instanceof InvalidArgumentError,
  );
  assert.equal(fixture.tokenCalls.length, before);
  assert.equal(fixture.integrations.size, 0);
});

test("Google consent without the required Calendar/Tasks scopes is refused", async () => {
  const fixture = createGoogleFixture();
  // A minimal response with only identity scopes: the service must reject it
  // instead of storing a connection that cannot create events or tasks.
  const originalFetch = fixture.fetchImpl;
  fixture.fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    if (url.href === GOOGLE_TOKEN_URL) {
      return jsonResponse(200, {
        access_token: "google-access-1",
        refresh_token: "google-refresh-1",
        expires_in: 3600,
        scope: "openid email",
        token_type: "Bearer",
      });
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  const service = createGoogleIntegrationService({
    config: GOOGLE_CONFIG,
    supabase: SUPABASE,
    fetchImpl: fixture.fetchImpl,
    now: () => FIXED_NOW,
    sleep: async () => {},
  });
  const started = await service.startConnect(OWNER_A, { timeZone: "Europe/Warsaw" });
  const state = new URL(started.authorizationUrl).searchParams.get("state") ?? "";
  await assert.rejects(
    service.completeConnect(TOKEN_A, OWNER_A, { code: "auth-code-ok", state }),
    (error: unknown) => error instanceof Error && error.name === "GoogleConsentError",
  );
  assert.equal(fixture.integrations.size, 0);
});

test("createCalendarEvent is retried safely, idempotent per key and rejects payload reuse", async () => {
  const fixture = createGoogleFixture();
  const sleeps: number[] = [];
  const service = await connect(fixture, createService(fixture, { sleep: async (ms) => { sleeps.push(ms); }, retryBaseMs: 5 }));
  const input = {
    title: "Zbiórka w harcówce",
    description: "Bezpieczny opis",
    location: "Harcówka",
    start: "2026-12-27T16:00:00+01:00",
    end: "2026-12-27T18:00:00+01:00",
    timeZone: "Europe/Warsaw",
    idempotencyKey: "event-key-0001",
  };
  fixture.eventFailures = [429];
  const first = await service.createCalendarEvent(TOKEN_A, OWNER_A, input);
  assert.equal(first.replayed, false);
  assert.equal(first.event.id, googleCalendarEventId(OWNER_A, input.idempotencyKey));
  assert.equal(first.event.title, input.title);
  assert.equal(first.event.timeZone, "Europe/Warsaw");
  assert.equal(fixture.eventAttempts, 2, "429 is retried once");
  assert.deepEqual(sleeps, [5]);
  assert.equal(fixture.calendarEventsCreated, 1);
  const sent = fixture.createdEventBodies[0]!;
  assert.equal(sent.id, first.event.id);
  assert.deepEqual(sent.start, { dateTime: input.start, timeZone: input.timeZone });
  assert.deepEqual(sent.end, { dateTime: input.end, timeZone: input.timeZone });

  const replay = await service.createCalendarEvent(TOKEN_A, OWNER_A, input);
  assert.equal(replay.replayed, true);
  assert.equal(replay.event.id, first.event.id);
  assert.equal(fixture.eventAttempts, 2, "replay never calls Google again");
  assert.equal(fixture.calendarEventsCreated, 1);

  await assert.rejects(
    service.createCalendarEvent(TOKEN_A, OWNER_A, { ...input, title: "Inny tytuł" }),
    (error: unknown) => error instanceof GoogleIdempotencyConflictError,
  );
  await assert.rejects(
    service.createCalendarEvent(TOKEN_A, OWNER_A, { ...input, timeZone: "Not/AZone", idempotencyKey: "event-key-0002" }),
    (error: unknown) => error instanceof InvalidArgumentError,
  );
  await assert.rejects(
    service.createCalendarEvent(TOKEN_A, OWNER_A, {
      ...input,
      start: "2026-12-27T18:00:00+01:00",
      end: "2026-12-27T16:00:00+01:00",
      idempotencyKey: "event-key-0003",
    }),
    (error: unknown) => error instanceof InvalidArgumentError,
  );
  await assert.rejects(
    service.createCalendarEvent(TOKEN_B, OWNER_B, { ...input, idempotencyKey: "event-key-0004" }),
    (error: unknown) => error instanceof GoogleNotConnectedError,
  );
  assert.equal(fixture.calendarEventsCreated, 1);
});

test("createTask is idempotent per key, normalizes due to UTC and retries 429", async () => {
  const fixture = createGoogleFixture();
  const sleeps: number[] = [];
  const service = await connect(fixture, createService(fixture, { sleep: async (ms) => { sleeps.push(ms); }, retryBaseMs: 5 }));
  const input = {
    title: "Zabierz latarkę",
    notes: "Sprawdź baterie",
    due: "2026-12-27T18:00:00+01:00",
    idempotencyKey: "task-key-0001",
  };
  fixture.taskFailures = [429];
  const first = await service.createTask(TOKEN_A, OWNER_A, input);
  assert.equal(first.replayed, false);
  assert.equal(first.task.id, "task-1");
  assert.equal(fixture.taskAttempts, 2);
  assert.deepEqual(sleeps, [5]);
  assert.equal(fixture.tasksCreated, 1);
  assert.equal(fixture.createdTaskBodies[0]?.due, "2026-12-27T17:00:00.000Z");
  assert.equal(fixture.createdTaskBodies[0]?.title, input.title);
  assert.equal(fixture.createdTaskBodies[0]?.notes, input.notes);

  const replay = await service.createTask(TOKEN_A, OWNER_A, input);
  assert.equal(replay.replayed, true);
  assert.equal(replay.task.id, first.task.id);
  assert.equal(fixture.taskAttempts, 2);
  assert.equal(fixture.tasksCreated, 1);

  await assert.rejects(
    service.createTask(TOKEN_A, OWNER_A, { ...input, notes: "changed" }),
    (error: unknown) => error instanceof GoogleIdempotencyConflictError,
  );
  await assert.rejects(
    service.createTask(TOKEN_A, OWNER_A, { ...input, due: "tomorrow", idempotencyKey: "task-key-0002" }),
    (error: unknown) => error instanceof InvalidArgumentError,
  );
});

test("expired access token refreshes once; invalid_grant marks reconnect-required", async () => {
  const fixture = createGoogleFixture();
  let clock = FIXED_NOW;
  const service = await connect(fixture, createService(fixture, { now: () => clock }));
  const beforeCiphertext = String(fixture.integrations.get("owner-a")?.token_ciphertext);
  clock += 3_600_001;
  const created = await service.createTask(TOKEN_A, OWNER_A, {
    title: "Po odświeżeniu",
    idempotencyKey: "task-refresh-1",
  });
  assert.equal(created.task.title, "Po odświeżeniu");
  assert.equal(fixture.refreshCalls, 1);
  const afterCiphertext = String(fixture.integrations.get("owner-a")?.token_ciphertext);
  assert.notEqual(afterCiphertext, beforeCiphertext);
  assert.equal(decryptTokenBundle(GOOGLE_CONFIG.tokenKey, OWNER_A, afterCiphertext)?.accessToken, "google-access-refreshed-1");

  clock += 3_600_001;
  fixture.invalidGrant = true;
  await assert.rejects(
    service.createTask(TOKEN_A, OWNER_A, { title: "Wymaga ponownego połączenia", idempotencyKey: "task-refresh-2" }),
    (error: unknown) => error instanceof GoogleReconnectRequiredError,
  );
  assert.equal(fixture.integrations.get("owner-a")?.status, "needs_reconnect");
  const status = await service.status(TOKEN_A);
  assert.equal(status.status, "needs_reconnect");
  assert.equal(status.connected, false);
});

test("disconnect revokes the Google grant, deletes local state and keeps it on revoke outage", async () => {
  const fixture = createGoogleFixture();
  const service = await connect(fixture);
  fixture.failRevokeStatus = 503;
  await assert.rejects(
    service.disconnect(TOKEN_A, OWNER_A),
    (error: unknown) => error instanceof GoogleUpstreamError && error.retryable === true,
  );
  assert.ok(fixture.integrations.has("owner-a"), "a failed revoke keeps the connection for retry");
  fixture.failRevokeStatus = 0;
  const result = await service.disconnect(TOKEN_A, OWNER_A);
  assert.deepEqual(result, { connected: false });
  assert.deepEqual(fixture.revokedTokens, ["google-refresh-1", "google-refresh-1"]);
  assert.equal(fixture.integrations.has("owner-a"), false);
  assert.equal((await service.status(TOKEN_A)).status, "disconnected");
  assert.deepEqual(await service.disconnect(TOKEN_A, OWNER_A), { connected: false });
  assert.equal(fixture.revokedTokens.length, 2);
});

test("token encryption is authenticated and bound to the owning user", () => {
  const bundle = {
    accessToken: "access-secret",
    refreshToken: "refresh-secret",
    expiresAt: FIXED_NOW + 3600_000,
    scope: GOOGLE_SCOPES.join(" "),
  };
  const envelope = encryptTokenBundle(GOOGLE_CONFIG.tokenKey, OWNER_A, bundle);
  assert.equal(envelope.includes("access-secret"), false);
  assert.equal(envelope.includes("refresh-secret"), false);
  assert.deepEqual(decryptTokenBundle(GOOGLE_CONFIG.tokenKey, OWNER_A, envelope), bundle);
  assert.equal(decryptTokenBundle(GOOGLE_CONFIG.tokenKey, OWNER_B, envelope), null);
  for (const partIndex of [1, 2, 3]) {
    const tampered = flipEnvelopePart(envelope, partIndex);
    assert.notEqual(tampered, envelope);
    assert.equal(
      decryptTokenBundle(GOOGLE_CONFIG.tokenKey, OWNER_A, tampered),
      null,
      `part ${partIndex} tamper must fail authentication`,
    );
  }
});

test("Google integration config fails closed on partial or unsafe values", () => {
  const valid = {
    ...BASE_ENV,
    GOOGLE_INTEGRATION_CLIENT_ID: "client-id",
    GOOGLE_INTEGRATION_CLIENT_SECRET: "client-secret",
    GOOGLE_INTEGRATION_TOKEN_KEY: TOKEN_KEY_B64,
  };
  const config = loadConfig(valid);
  assert.equal(config.googleIntegration?.clientId, "client-id");
  assert.equal(config.googleIntegration?.redirectUri, "https://panel.zariszlif.pl/integrations/google/callback/");
  assert.equal(loadConfig(BASE_ENV).googleIntegration, undefined);
  for (const [name, env] of [
    ["missing secret", { ...valid, GOOGLE_INTEGRATION_CLIENT_SECRET: undefined }],
    ["short key", { ...valid, GOOGLE_INTEGRATION_TOKEN_KEY: Buffer.alloc(16, 1).toString("base64url") }],
    ["wrong origin", { ...valid, GOOGLE_INTEGRATION_REDIRECT_URI: "https://evil.example/integrations/google/callback/" }],
    ["wrong path", { ...valid, GOOGLE_INTEGRATION_REDIRECT_URI: "https://panel.zariszlif.pl/auth/" }],
    ["query in redirect", { ...valid, GOOGLE_INTEGRATION_REDIRECT_URI: "https://panel.zariszlif.pl/integrations/google/callback/?next=x" }],
  ] as Array<[string, NodeJS.ProcessEnv]>) {
    assert.throws(() => loadConfig(env), (error: unknown) => error instanceof ConfigError, name);
  }
});

test("migration defines forced owner RLS, explicit grants and additive rollback", () => {
  const forward = readFileSync(
    fileURLToPath(new URL("../migrations/20261224_google_integrations.sql", import.meta.url)),
    "utf8",
  );
  const rollback = readFileSync(
    fileURLToPath(new URL("../migrations/20261224_google_integrations_rollback.sql", import.meta.url)),
    "utf8",
  );
  const sql = forward.replace(/--.*$/gm, "");
  for (const table of ["public.google_integrations", "public.google_integration_writes"]) {
    assert.match(sql, new RegExp(`alter table ${table.replace(".", "\\.")} enable row level security`, "i"));
    assert.match(sql, new RegExp(`alter table ${table.replace(".", "\\.")} force row level security`, "i"));
    assert.match(sql, new RegExp(`revoke all on table ${table.replace(".", "\\.")} from anon`, "i"));
    assert.match(sql, new RegExp(`grant select, insert, update, delete on table ${table.replace(".", "\\.")} to authenticated`, "i"));
  }
  assert.match(sql, /owner_id = auth\.uid\(\)/);
  assert.match(sql, /references public\.google_integrations \(owner_id\) on delete cascade/i);
  assert.match(sql, /revoke all on function public\.google_integrations_touch\(\) from public/i);
  assert.doesNotMatch(sql, /\bgrant\b[^;]*\bto anon\b/i);
  assert.match(rollback, /drop table if exists public\.google_integration_writes;/);
  assert.match(rollback, /drop table if exists public\.google_integrations;/);
});
