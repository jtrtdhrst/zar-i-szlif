import test from "node:test";
import assert from "node:assert/strict";
import {
  GOOGLE_INTEGRATION_API,
  GOOGLE_INTEGRATION_CALLBACK_PATH,
  browserTimeZone,
  buildCalendarEventPayload,
  buildGoogleTaskPayload,
  createGoogleIdempotencyKey,
  createGoogleIntegrationClient,
  isGoogleAuthorizationUrl,
  mapGoogleApiError,
} from "../src/google-integration.js";
import {
  callbackCleanUrl,
  callbackMessage,
  completeGoogleCallback,
  parseGoogleCallback,
} from "../public/integrations/google/callback/core.js";
import { SUPABASE_SESSION_KEY } from "../public/auth/session.js";

function memoryStorage(entries = {}) {
  const values = new Map(Object.entries(entries));
  return {
    get length() { return values.size; },
    key(index) { return [...values.keys()][index] ?? null; },
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
  };
}

function sessionStorage(token, user, expiresAt = 4102444800) {
  return memoryStorage({
    [SUPABASE_SESSION_KEY]: JSON.stringify({ access_token: token, expires_at: expiresAt, user }),
  });
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("Google integration client sends the Supabase bearer and never stores Google tokens", async () => {
  const calls = [];
  const client = createGoogleIntegrationClient({
    storage: sessionStorage("supabase-token-a", { id: "user-a", email: "a@example.com" }),
    fetchImpl: async (url, init = {}) => {
      calls.push({ url, init });
      const path = new URL(url).pathname.replace("/api/integrations/google", "");
      if (path === "/status") {
        return jsonResponse(200, {
          configured: true,
          connected: true,
          status: "connected",
          googleEmail: "a@example.com",
          timeZone: "Europe/Warsaw",
          calendarReady: true,
          taskListReady: true,
        });
      }
      if (path === "/connect") {
        return jsonResponse(200, {
          authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?client_id=c&state=s&code_challenge=x",
          expiresInSeconds: 600,
        });
      }
      if (path === "/disconnect") return jsonResponse(200, { connected: false });
      if (path === "/calendar/events") {
        return jsonResponse(201, { event: { id: "app123", title: "Zbiórka" }, replayed: false });
      }
      if (path === "/tasks") {
        return jsonResponse(201, { task: { id: "task-1", title: "Latarka" }, replayed: false });
      }
      return jsonResponse(404, { error: "not_found" });
    },
  });
  const status = await client.status();
  assert.equal(status.status, "connected");
  assert.equal(status.googleEmail, "a@example.com");
  assert.equal(calls[0].url, `${GOOGLE_INTEGRATION_API}/status`);
  assert.equal(calls[0].init.headers.authorization, "Bearer supabase-token-a");
  assert.equal(calls[0].init.cache, "no-store");

  const started = await client.start({ timeZone: "Europe/Warsaw" });
  assert.match(started.authorizationUrl, /accounts\.google\.com/);
  assert.equal(calls[1].url, `${GOOGLE_INTEGRATION_API}/connect`);
  assert.deepEqual(JSON.parse(calls[1].init.body), { timeZone: "Europe/Warsaw" });

  const event = await client.createEvent({
    title: "Zbiórka",
    description: null,
    location: null,
    start: "2026-12-27T15:00:00.000Z",
    end: "2026-12-27T17:00:00.000Z",
    timeZone: "Europe/Warsaw",
    idempotencyKey: "web.event.0001",
  });
  assert.equal(event.event.id, "app123");
  assert.equal(calls[2].init.headers.authorization, "Bearer supabase-token-a");
  assert.equal(JSON.parse(calls[2].init.body).idempotencyKey, "web.event.0001");

  const task = await client.createTask({
    title: "Latarka",
    notes: null,
    due: null,
    idempotencyKey: "web.task.0001",
  });
  assert.equal(task.task.id, "task-1");

  const disconnected = await client.disconnect();
  assert.equal(disconnected.status, "disconnected");
  assert.equal(calls.at(-1).url, `${GOOGLE_INTEGRATION_API}/disconnect`);
});

test("unsafe OAuth targets are rejected instead of followed", async () => {
  assert.equal(isGoogleAuthorizationUrl("https://accounts.google.com/o/oauth2/v2/auth?client_id=c&state=s&code_challenge=x"), true);
  for (const value of [
    "http://accounts.google.com/o/oauth2/v2/auth?client_id=c&state=s&code_challenge=x",
    "https://accounts.google.com.evil.example/o/oauth2/v2/auth?client_id=c&state=s&code_challenge=x",
    "https://user:pass@accounts.google.com/o/oauth2/v2/auth?client_id=c&state=s&code_challenge=x",
    "https://accounts.google.com/other?client_id=c&state=s&code_challenge=x",
    "javascript:alert(1)",
  ]) {
    assert.equal(isGoogleAuthorizationUrl(value), false, value);
  }
  const client = createGoogleIntegrationClient({
    storage: sessionStorage("token-a", { id: "user-a" }),
    fetchImpl: async () => jsonResponse(200, { authorizationUrl: "https://evil.example/auth", expiresInSeconds: 600 }),
  });
  await assert.rejects(client.start(), (error) => error.code === "invalid_response");
});

test("client payloads convert visible dates to RFC3339 and keep idempotency keys bounded", () => {
  const event = buildCalendarEventPayload(
    {
      title: "  Zbiórka  ",
      description: " opis ",
      location: " ",
      start: "2026-12-27T16:00:00+01:00",
      end: "2026-12-27T18:00:00+01:00",
    },
    "web.event.0001",
    "Europe/Warsaw",
  );
  assert.equal(event.title, "Zbiórka");
  assert.equal(event.description, "opis");
  assert.equal(event.location, null);
  assert.equal(event.timeZone, "Europe/Warsaw");
  assert.equal(event.start, "2026-12-27T15:00:00.000Z");
  assert.equal(event.end, "2026-12-27T17:00:00.000Z");
  assert.equal(event.idempotencyKey, "web.event.0001");

  const task = buildGoogleTaskPayload(
    { title: " Latarka ", due: "2026-12-27T18:00:00+01:00", notes: "" },
    "web.task.0001",
  );
  assert.equal(task.title, "Latarka");
  assert.equal(task.notes, null);
  assert.equal(task.due, "2026-12-27T17:00:00.000Z");
  const key = createGoogleIdempotencyKey("google.event", 1700000000000, "abc12345");
  assert.match(key, /^[A-Za-z0-9._:-]{8,128}$/);
  assert.equal(typeof browserTimeZone(), "string");
  assert.equal(GOOGLE_INTEGRATION_CALLBACK_PATH, "/integrations/google/callback/");
});

test("API failures map to safe Polish messages and never echo a token", async () => {
  assert.equal(mapGoogleApiError(409, { error: "google_reconnect_required" }).code, "google_reconnect_required");
  assert.equal(mapGoogleApiError(409, { error: "idempotency_conflict" }).code, "idempotency_conflict");
  assert.equal(mapGoogleApiError(502, { error: "google_upstream_error", retryable: true }).retryable, true);
  const client = createGoogleIntegrationClient({
    storage: sessionStorage("secret-token", { id: "user-a" }),
    fetchImpl: async () => jsonResponse(401, { error: "invalid_token" }),
  });
  await assert.rejects(client.status(), (error) => {
    assert.equal(error.code, "unauthorized");
    assert.equal(error.message.includes("secret-token"), false);
    return true;
  });
  let called = false;
  const expired = createGoogleIntegrationClient({
    storage: sessionStorage("token-a", { id: "user-a" }, 1),
    fetchImpl: async () => {
      called = true;
      return jsonResponse(200, {});
    },
  });
  await assert.rejects(expired.status(), (error) => error.code === "auth_expired");
  assert.equal(called, false);
});

test("Google callback completes with the session, cleans the URL and handles denial", async () => {
  const page = new URL("https://panel.zariszlif.pl/integrations/google/callback/?code=abcdefgh12345678&state=abcdefghijklmnopqrstuvwxyz");
  const parsed = parseGoogleCallback(page);
  assert.equal(parsed.kind, "code");
  assert.equal(callbackCleanUrl(page), "https://panel.zariszlif.pl/integrations/google/callback/");

  const calls = [];
  const storage = sessionStorage("token-a", { id: "user-a" });
  const result = await completeGoogleCallback({
    pageUrl: page,
    storage,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return jsonResponse(200, { status: "connected" });
    },
  });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${GOOGLE_INTEGRATION_API}/complete`);
  assert.equal(calls[0].init.headers.authorization, "Bearer token-a");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    code: "abcdefgh12345678",
    state: "abcdefghijklmnopqrstuvwxyz",
  });

  const denied = parseGoogleCallback(new URL("https://panel.zariszlif.pl/integrations/google/callback/?error=access_denied"));
  assert.deepEqual(denied, { kind: "error", error: "access_denied" });
  assert.match(callbackMessage(denied), /anulowane/);
  const deniedResult = await completeGoogleCallback({
    pageUrl: new URL("https://panel.zariszlif.pl/integrations/google/callback/?error=access_denied"),
    storage,
    fetchImpl: async () => {
      throw new Error("must not call API");
    },
  });
  assert.equal(deniedResult.ok, false);
  assert.equal(deniedResult.code, "denied");

  const noSession = await completeGoogleCallback({
    pageUrl: page,
    storage: memoryStorage(),
    fetchImpl: async () => {
      throw new Error("must not call API");
    },
  });
  assert.equal(noSession.code, "auth_missing");
});
