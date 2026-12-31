import { applyMauticContactAction } from "./mautic";
import { beforeEach, describe, it, expect } from "vitest";
import type { KVNamespace } from "@cloudflare/workers-types";
import {
  MAUTIC_OUTBOX_PREFIX,
  drainMauticOutbox,
  enqueueMauticContact,
  handleMauticRegistrationWebhook,
  maskEmail,
  mauticContactKey,
  normalizeEmail,
  resetMauticTokenCache,
  upsertMauticContact,
  type MauticEnv,
} from "./mautic";

const NOW = 1_800_000_000_000;
const TOKEN_URL = "https://mautic.example/oauth/v2/token";
const CONFIG = { baseUrl: "https://mautic.example", clientId: "client-id", clientSecret: "client-secret" };

const ENV: MauticEnv = {
  MAUTIC_ONBOARDING_ENABLED: "true",
  MAUTIC_BASE_URL: "https://mautic.example",
  MAUTIC_CLIENT_ID: "client-id",
  MAUTIC_CLIENT_SECRET: "client-secret",
  MAUTIC_WEBHOOK_SECRET: "hook-secret",
};

function tokenJson(overrides: Record<string, unknown> = {}, status = 200): Response {
  return new Response(
    JSON.stringify({ access_token: "token-1", expires_in: 3600, token_type: "bearer", scope: "", ...overrides }),
    { status, headers: { "content-type": "application/json" } },
  );
}

beforeEach(() => {
  resetMauticTokenCache();
});

function fakeKv(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  const kv = {
    store,
    async get(key: string) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list({ prefix = "", limit = 1000 }: { prefix?: string; limit?: number } = {}) {
      const keys = [...store.keys()]
        .filter((key) => key.startsWith(prefix))
        .slice(0, limit)
        .map((name) => ({ name }));
      return { keys, list_complete: true, cursor: undefined };
    },
  };
  return kv as unknown as KVNamespace & { store: Map<string, string> };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

interface FakeCall {
  url: string;
  method: string;
  body?: string;
  headers: Headers;
}

/** Contact-API handler; the OAuth token endpoint is answered separately. */
function fakeFetch(
  handler: (call: FakeCall) => Response,
  tokenHandler: (call: FakeCall) => Response = () => tokenJson(),
) {
  const calls: FakeCall[] = [];
  const impl = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = {
      url: String(input),
      method: String(init.method ?? "GET"),
      body: init.body as string | undefined,
      headers: new Headers(init.headers),
    };
    calls.push(call);
    if (call.url === TOKEN_URL) return tokenHandler(call);
    return handler(call);
  };
  return Object.assign(impl, { calls }) as unknown as typeof fetch & { calls: FakeCall[] };
}

function contactCalls(fetchImpl: { calls: FakeCall[] }): FakeCall[] {
  return fetchImpl.calls.filter((call) => call.url !== TOKEN_URL);
}

function tokenCalls(fetchImpl: { calls: FakeCall[] }): FakeCall[] {
  return fetchImpl.calls.filter((call) => call.url === TOKEN_URL);
}

function fakeCtx() {
  const pending: Array<Promise<unknown>> = [];
  return {
    pending,
    waitUntil(promise: Promise<unknown>) {
      pending.push(promise);
    },
  };
}

async function settle(ctx: { pending: Array<Promise<unknown>> }) {
  await Promise.all(ctx.pending);
}

describe("mautic helpers", () => {
  it("normalizes a valid e-mail and rejects malformed input", () => {
    expect(normalizeEmail("  User@Example.COM ")).toBe("user@example.com");
    for (const bad of ["", "no-at", "a@b", "a b@example.com", "x".repeat(250) + "@example.com", null, 42]) {
      expect(normalizeEmail(bad)).toBeNull();
    }
  });

  it("masks the local part of an e-mail for logs", () => {
    expect(maskEmail("user@example.com")).toBe("u**r@example.com");
    expect(maskEmail("ab@example.com")).toBe("**@example.com");
    expect(maskEmail("not-an-email")).toBe("***");
  });

  it("derives one deterministic key per normalized e-mail", async () => {
    const a = await mauticContactKey("user@example.com");
    const b = await mauticContactKey("user@example.com");
    const c = await mauticContactKey("other@example.com");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a.startsWith(MAUTIC_OUTBOX_PREFIX)).toBe(true);
    // The key never contains the e-mail itself.
    expect(a.includes("user")).toBe(false);
  });
});

describe("mautic contact upsert", () => {
  it("creates a contact when the dedupe search finds none", async () => {
    const fetchImpl = fakeFetch(({ url }) => {
      if (url.includes("/api/contacts?")) return json({ total: "0", contacts: {} });
      if (url.endsWith("/api/contacts/new")) return json({ contact: { id: 7, email: "user@example.com" } }, 201);
      return json({}, 500);
    });
    const result = await upsertMauticContact("user@example.com", CONFIG, fetchImpl);
    expect(result).toMatchObject({ ok: true, action: "created" });
    expect(contactCalls(fetchImpl).map((call) => call.method)).toEqual(["GET", "POST"]);
    expect(JSON.parse(contactCalls(fetchImpl)[1].body ?? "{}")).toEqual({ email: "user@example.com" });
  });

  it("treats an existing contact as success without a second write", async () => {
    const fetchImpl = fakeFetch(({ url }) =>
      url.includes("/api/contacts?") ? json({ total: "1", contacts: { "7": { id: 7, email: "user@example.com" } } }) : json({}, 500),
    );
    const result = await upsertMauticContact("user@example.com", CONFIG, fetchImpl);
    expect(result).toMatchObject({ ok: true, action: "existing" });
    expect(contactCalls(fetchImpl)).toHaveLength(1);
  });

  it("never creates blind when the dedupe search fails", async () => {
    const fetchImpl = fakeFetch(() => json({}, 500));
    const result = await upsertMauticContact("user@example.com", CONFIG, fetchImpl);
    expect(result).toMatchObject({ ok: false, retryable: true, status: 500 });
    expect(contactCalls(fetchImpl)).toHaveLength(1);
  });

  it("fails closed on a 200 search with invalid JSON or missing fields", async () => {
    const bodies = [
      new Response("not json", { status: 200 }),
      json({}),
      json({ total: "one" }),
      json({ total: "1" }),
      json({ total: "0", contacts: { "7": { id: 7, email: "user@example.com" } } }),
      json({ total: "1", contacts: { "7": { id: 7 } } }),
    ];
    for (const body of bodies) {
      const fetchImpl = fakeFetch(({ url }) => (url.includes("/api/contacts?") ? body.clone() : json({ contact: { id: 1, email: "user@example.com" } }, 201)));
      const result = await upsertMauticContact("user@example.com", CONFIG, fetchImpl);
      expect(result).toMatchObject({ ok: false, retryable: true });
      expect(["malformed", "mismatch"]).toContain(result.reason);
      expect(contactCalls(fetchImpl)).toHaveLength(1);
    }
  });

  it("fails closed on an ambiguous search result instead of picking the first id", async () => {
    const fetchImpl = fakeFetch(() =>
      json({
        total: "2",
        contacts: {
          "7": { id: 7, email: "user@example.com" },
          "8": { id: 8, email: "user@example.com" },
        },
      }),
    );
    const result = await upsertMauticContact("user@example.com", CONFIG, fetchImpl);
    expect(result).toMatchObject({ ok: false, retryable: true, reason: "ambiguous" });
    expect(contactCalls(fetchImpl)).toHaveLength(1);
  });

  it("never accepts a returned contact whose normalized e-mail differs", async () => {
    const fetchImpl = fakeFetch(() =>
      json({ total: "1", contacts: { "7": { id: 7, fields: { all: [{ alias: "email", value: "Other@Example.com " }] } } } }),
    );
    const result = await upsertMauticContact("user@example.com", CONFIG, fetchImpl);
    expect(result).toMatchObject({ ok: false, retryable: true, reason: "mismatch" });
    expect(contactCalls(fetchImpl)).toHaveLength(1);
  });

  it("rejects an unproven create response and lets the retry read it back", async () => {
    let createCalls = 0;
    const fetchImpl = fakeFetch(({ url }) => {
      if (url.includes("/api/contacts?")) {
        return createCalls === 0
          ? json({ total: "0", contacts: {} })
          : json({ total: "1", contacts: { "7": { id: 7, email: "user@example.com" } } });
      }
      createCalls += 1;
      return json({ contact: { id: 7 } }, 201); // no e-mail proof
    });
    const first = await upsertMauticContact("user@example.com", CONFIG, fetchImpl);
    expect(first).toMatchObject({ ok: false, retryable: true, reason: "create_unverified" });
    const retry = await upsertMauticContact("user@example.com", CONFIG, fetchImpl);
    expect(retry).toMatchObject({ ok: true, action: "existing" });
    expect(createCalls).toBe(1);
  });

  it("is idempotent across retries of one registration", async () => {
    const kv = fakeKv();
    let mauticUp = false;
    const fetchImpl = fakeFetch(({ url }) => {
      if (url.includes("/api/contacts?")) return mauticUp ? json({ total: "1", contacts: { "7": { id: 7, email: "user@example.com" } } }) : json({}, 503);
      return json({ contact: { id: 7, email: "user@example.com" } }, 201);
    });
    let clock = NOW;
    await enqueueMauticContact(kv, "user@example.com", () => clock);
    const first = await drainMauticOutbox({ kv, env: ENV, fetchImpl, now: () => clock });
    expect(first.retried).toBe(1);
    const entry = JSON.parse(kv.store.get([...kv.store.keys()][0]) ?? "{}");
    mauticUp = true;
    clock = entry.nextAttemptAt;
    const second = await drainMauticOutbox({ kv, env: ENV, fetchImpl, now: () => clock });
    expect(second.succeeded).toBe(1);
    expect(kv.store.size).toBe(0);
    expect(contactCalls(fetchImpl).filter((call) => call.method === "POST")).toHaveLength(0);
  });

  it("classifies rate limits and auth failures", async () => {
    const limited = fakeFetch(() => json({}, 429));
    expect(await upsertMauticContact("user@example.com", CONFIG, limited)).toMatchObject({ ok: false, retryable: true });

    const denied = fakeFetch(() => json({}, 401));
    expect(await upsertMauticContact("user@example.com", CONFIG, denied)).toMatchObject({ ok: false, retryable: false });

    const network = fakeFetch(() => {
      throw new Error("cold start");
    });
    expect(await upsertMauticContact("user@example.com", CONFIG, network)).toMatchObject({ ok: false, retryable: true, status: 0 });
  });
});

describe("mautic 7 keyed fields.all payloads", () => {
  const liveSearch = (email: string) =>
    json({
      total: "1",
      contacts: {
        "6": {
          id: 6,
          fields: { all: { email }, core: { email } },
        },
      },
    });
  const liveCreate = (email: string) =>
    json({ contact: { id: 6, fields: { all: { email }, core: { email } } } }, 201);

  it("confirms an existing contact from the live keyed search shape and deletes the outbox key", async () => {
    const kv = fakeKv();
    await enqueueMauticContact(kv, "User@Example.com ", () => NOW);
    const fetchImpl = fakeFetch(({ url }) => (url.includes("/api/contacts?") ? liveSearch("User@Example.com ") : json({}, 500)));

    const direct = await upsertMauticContact("user@example.com", CONFIG, fetchImpl);
    expect(direct).toMatchObject({ ok: true, action: "existing" });
    expect(contactCalls(fetchImpl).map((call) => call.method)).toEqual(["GET"]);

    const drained = await drainMauticOutbox({ kv, env: ENV, fetchImpl, now: () => NOW });
    expect(drained).toMatchObject({ attempted: 1, succeeded: 1, retried: 0, dropped: 0 });
    expect(kv.store.size).toBe(0);
    expect(contactCalls(fetchImpl).map((call) => call.method)).toEqual(["GET", "GET"]);
  });

  it("confirms a created contact from the live keyed create shape and deletes the outbox key", async () => {
    const kv = fakeKv();
    await enqueueMauticContact(kv, "user@example.com", () => NOW);
    const fetchImpl = fakeFetch(({ url }) => {
      if (url.includes("/api/contacts?")) return json({ total: "0", contacts: {} });
      if (url.endsWith("/api/contacts/new")) return liveCreate(" User@Example.COM ");
      return json({}, 500);
    });

    const result = await drainMauticOutbox({ kv, env: ENV, fetchImpl, now: () => NOW });
    expect(result).toMatchObject({ attempted: 1, succeeded: 1, retried: 0, dropped: 0 });
    expect(kv.store.size).toBe(0);
    expect(contactCalls(fetchImpl).map((call) => call.method)).toEqual(["GET", "POST"]);
  });

  it("completes a retry as existing from the live keyed shape without creating a second contact", async () => {
    const kv = fakeKv();
    let clock = NOW;
    let contactExists = false;
    const fetchImpl = fakeFetch(({ url, method }) => {
      if (url.includes("/api/contacts?") && method === "GET") {
        return contactExists ? liveSearch("user@example.com") : json({}, 503);
      }
      return liveCreate("user@example.com");
    });
    await enqueueMauticContact(kv, "user@example.com", () => clock);

    const first = await drainMauticOutbox({ kv, env: ENV, fetchImpl, now: () => clock });
    expect(first.retried).toBe(1);
    const key = [...kv.store.keys()][0];
    const pending = JSON.parse(kv.store.get(key) ?? "{}");
    expect(pending.attempts).toBe(1);

    contactExists = true;
    clock = pending.nextAttemptAt;
    const retry = await drainMauticOutbox({ kv, env: ENV, fetchImpl, now: () => clock });
    expect(retry).toMatchObject({ attempted: 1, succeeded: 1, retried: 0, dropped: 0 });
    expect(kv.store.size).toBe(0);
    expect(contactCalls(fetchImpl).filter((call) => call.method === "POST")).toHaveLength(0);
  });

  it("fails closed on malformed, missing, wrong or conflicting keyed search results", async () => {
    const bodies = [
      json({ total: "1", contacts: { "6": { id: 6, fields: { all: {} } } } }),
      json({ total: "1", contacts: { "6": { id: 6, fields: { all: { email: "other@example.com" } } } } }),
      json({ total: "1", contacts: { "6": { id: 6, fields: { all: { email: ["user@example.com"] } } } } }),
      json({ total: "1", contacts: { "6": { id: 6, fields: { all: "user@example.com" } } } }),
      json({ total: "1", contacts: { "6": { id: 6, fields: { all: { email: "user@example.com" }, email: "other@example.com" } } } }),
      json({ total: "2", contacts: { "6": { id: 6, fields: { all: { email: "user@example.com" } } } } }),
      json({ total: "0", contacts: { "6": { id: 6, fields: { all: { email: "user@example.com" } } } } }),
      json({ total: "two", contacts: {} }),
    ];
    for (const body of bodies) {
      let creates = 0;
      const fetchImpl = fakeFetch(({ url }) => {
        if (url.includes("/api/contacts?")) return body.clone();
        creates += 1;
        return liveCreate("user@example.com");
      });
      const result = await upsertMauticContact("user@example.com", CONFIG, fetchImpl);
      expect(result).toMatchObject({ ok: false, retryable: true });
      expect(["malformed", "mismatch", "ambiguous"]).toContain(result.reason);
      expect(creates).toBe(0);
      expect(contactCalls(fetchImpl)).toHaveLength(1);
    }
  });

  it("fails closed on missing, wrong or malformed keyed create responses", async () => {
    const bodies = [
      json({ contact: { id: 6, fields: { all: {} } } }, 201),
      json({ contact: { id: 6, fields: { all: { email: "other@example.com" } } } }, 201),
      json({ contact: { id: 6, fields: { all: { email: 42 } } } }, 201),
      json({ contact: { id: 6, fields: { all: { email: "user@example.com" }, email: "other@example.com" } } }, 201),
      json({ contact: { id: 6 } }, 201),
    ];
    for (const body of bodies) {
      const fetchImpl = fakeFetch(({ url }) => (url.includes("/api/contacts?") ? json({ total: "0", contacts: {} }) : body.clone()));
      const result = await upsertMauticContact("user@example.com", CONFIG, fetchImpl);
      expect(result).toMatchObject({ ok: false, retryable: true, reason: "create_unverified" });
      expect(contactCalls(fetchImpl).map((call) => call.method)).toEqual(["GET", "POST"]);
    }
  });
});

describe("mautic oauth2", () => {
  const existing = () => json({ total: "1", contacts: { "7": { id: 7, email: "user@example.com" } } });

  it("exchanges client credentials once and sends only the bearer token to the API", async () => {
    const fetchImpl = fakeFetch(() => existing());
    const result = await upsertMauticContact("user@example.com", CONFIG, fetchImpl, () => NOW);
    expect(result).toMatchObject({ ok: true, action: "existing" });

    expect(tokenCalls(fetchImpl)).toHaveLength(1);
    const tokenCall = tokenCalls(fetchImpl)[0];
    expect(tokenCall.url).toBe(TOKEN_URL);
    expect(tokenCall.method).toBe("POST");
    expect(tokenCall.headers.get("content-type")).toContain("application/x-www-form-urlencoded");
    const form = new URLSearchParams(tokenCall.body ?? "");
    expect(form.get("grant_type")).toBe("client_credentials");
    expect(form.get("client_id")).toBe("client-id");
    expect(form.get("client_secret")).toBe("client-secret");

    const [contactCall] = contactCalls(fetchImpl);
    expect(contactCall.headers.get("authorization")).toBe("Bearer token-1");
    expect(contactCall.url).not.toContain("token-1");
    expect(contactCall.url).not.toContain("client-secret");
  });

  it("reuses the token until its expiry and exchanges again afterwards", async () => {
    const fetchImpl = fakeFetch(() => existing());
    await upsertMauticContact("user@example.com", CONFIG, fetchImpl, () => NOW);
    await upsertMauticContact("user@example.com", CONFIG, fetchImpl, () => NOW + 3_500_000);
    expect(tokenCalls(fetchImpl)).toHaveLength(1);
    await upsertMauticContact("user@example.com", CONFIG, fetchImpl, () => NOW + 3_600_000);
    expect(tokenCalls(fetchImpl)).toHaveLength(2);
  });

  it("refreshes once after a 401 and succeeds with the new token", async () => {
    let contactAttempts = 0;
    let issued = 0;
    const fetchImpl = fakeFetch(
      () => (contactAttempts++ === 0 ? json({}, 401) : existing()),
      () => tokenJson({ access_token: `token-${++issued}` }),
    );
    const result = await upsertMauticContact("user@example.com", CONFIG, fetchImpl, () => NOW);
    expect(result).toMatchObject({ ok: true, action: "existing" });
    expect(tokenCalls(fetchImpl)).toHaveLength(2);
    expect(contactCalls(fetchImpl)).toHaveLength(2);
    expect(contactCalls(fetchImpl)[1].headers.get("authorization")).toBe("Bearer token-2");
  });

  it("stops after one refresh when the API keeps rejecting the token", async () => {
    const fetchImpl = fakeFetch(() => json({}, 401));
    const result = await upsertMauticContact("user@example.com", CONFIG, fetchImpl, () => NOW);
    expect(result).toMatchObject({ ok: false, retryable: false, status: 401 });
    expect(tokenCalls(fetchImpl)).toHaveLength(2);
    expect(contactCalls(fetchImpl)).toHaveLength(2);
  });

  it("fails closed on a rejected token exchange without calling the API", async () => {
    const fetchImpl = fakeFetch(() => existing(), () => json({ error: "invalid_client" }, 400));
    const result = await upsertMauticContact("user@example.com", CONFIG, fetchImpl, () => NOW);
    expect(result).toMatchObject({ ok: false, retryable: false, status: 400, reason: "token" });
    expect(contactCalls(fetchImpl)).toHaveLength(0);
  });

  it("retries a transient token failure but never calls the API without a token", async () => {
    const serverError = fakeFetch(() => existing(), () => json({}, 503));
    expect(await upsertMauticContact("user@example.com", CONFIG, serverError, () => NOW)).toMatchObject({
      ok: false,
      retryable: true,
      status: 503,
      reason: "token",
    });
    const network = fakeFetch(() => existing(), () => {
      throw new Error("cold start");
    });
    expect(await upsertMauticContact("user@example.com", CONFIG, network, () => NOW)).toMatchObject({
      ok: false,
      retryable: true,
      status: 0,
      reason: "token",
    });
    for (const impl of [serverError, network]) expect(contactCalls(impl)).toHaveLength(0);
  });

  it("fails closed on malformed token responses", async () => {
    const bodies: Response[] = [
      new Response("not json", { status: 200 }),
      json({}),
      json({ access_token: "", expires_in: 3600 }),
      json({ access_token: "token-1" }),
      json({ access_token: "token-1", expires_in: "3600" }),
      json({ access_token: "token-1", expires_in: 0 }),
      json({ access_token: "token-1", expires_in: 3600, token_type: "mac" }),
    ];
    for (const body of bodies) {
      const fetchImpl = fakeFetch(() => existing(), () => body.clone());
      const result = await upsertMauticContact("user@example.com", CONFIG, fetchImpl, () => NOW);
      expect(result).toMatchObject({ ok: false, retryable: true, reason: "token" });
      expect(contactCalls(fetchImpl)).toHaveLength(0);
    }
  });

  it("never logs credentials or places them in a URL", async () => {
    const logs: string[] = [];
    const kv = fakeKv();
    await enqueueMauticContact(kv, "user@example.com", () => NOW);
    const fetchImpl = fakeFetch(() => json({}, 503));
    const result = await drainMauticOutbox({
      kv,
      env: ENV,
      fetchImpl,
      now: () => NOW,
      log: (...args) => logs.push(args.join(" ")),
    });
    expect(result.retried).toBe(1);
    expect(logs.length).toBeGreaterThan(0);
    const exposed = [...logs, ...fetchImpl.calls.map((call) => call.url)].join("\n");
    expect(exposed).not.toContain("client-secret");
    expect(exposed).not.toContain("client-id");
    expect(exposed).not.toContain("token-1");
  });
});

describe("mautic outbox", () => {
  it("collapses repeated registrations into one entry and preserves backoff", async () => {
    const kv = fakeKv();
    const now = () => NOW;
    const first = await enqueueMauticContact(kv, "user@example.com", now);
    const stored = JSON.parse(kv.store.get(first!) ?? "{}");
    kv.store.set(first!, JSON.stringify({ ...stored, attempts: 3, nextAttemptAt: NOW + 900_000 }));
    const second = await enqueueMauticContact(kv, "USER@example.com", now);
    expect(second).toBe(first);
    expect(kv.store.size).toBe(1);
    const entry = JSON.parse(kv.store.get(first!) ?? "{}");
    expect(entry.attempts).toBe(3);
    expect(entry.nextAttemptAt).toBe(NOW + 900_000);
  });

  it("retries a failed drain with backoff and succeeds on a later tick", async () => {
    const kv = fakeKv();
    let clock = NOW;
    let fail = true;
    const fetchImpl = fakeFetch(({ url }) => {
      if (url.includes("/api/contacts?")) return fail ? json({}, 503) : json({ total: "0", contacts: {} });
      return json({ contact: { id: 1, email: "user@example.com" } }, 201);
    });
    await enqueueMauticContact(kv, "user@example.com", () => clock);

    const first = await drainMauticOutbox({ kv, env: ENV, fetchImpl, now: () => clock });
    expect(first.retried).toBe(1);
    const key = [...kv.store.keys()][0];
    const entry = JSON.parse(kv.store.get(key) ?? "{}");
    expect(entry.attempts).toBe(1);
    expect(entry.nextAttemptAt).toBe(clock + 60_000);

    // Not due yet: untouched, no request.
    const callsBefore = contactCalls(fetchImpl).length;
    const early = await drainMauticOutbox({ kv, env: ENV, fetchImpl, now: () => clock });
    expect(early.attempted).toBe(1);
    expect(contactCalls(fetchImpl).length).toBe(callsBefore);

    fail = false;
    clock = entry.nextAttemptAt;
    const later = await drainMauticOutbox({ kv, env: ENV, fetchImpl, now: () => clock });
    expect(later.succeeded).toBe(1);
    expect(kv.store.size).toBe(0);
  });

  it("drops a permanently denied contact instead of retrying forever", async () => {
    const kv = fakeKv();
    await enqueueMauticContact(kv, "user@example.com", () => NOW);
    const fetchImpl = fakeFetch(() => json({}, 403));
    const result = await drainMauticOutbox({ kv, env: ENV, fetchImpl, now: () => NOW });
    expect(result.dropped).toBe(1);
    expect(kv.store.size).toBe(0);
  });

  it("does nothing when disabled or unconfigured", async () => {
    const kv = fakeKv();
    await enqueueMauticContact(kv, "user@example.com", () => NOW);
    const fetchImpl = fakeFetch(() => json({}, 500));
    const disabled = await drainMauticOutbox({ kv, env: { ...ENV, MAUTIC_ONBOARDING_ENABLED: "false" }, fetchImpl, now: () => NOW });
    expect(disabled.skipped).toBe("disabled");
    const unconfigured = await drainMauticOutbox({ kv, env: { ...ENV, MAUTIC_CLIENT_SECRET: "" }, fetchImpl, now: () => NOW });
    expect(unconfigured.skipped).toBe("unconfigured");
    expect(fetchImpl.calls).toHaveLength(0);
    expect(kv.store.size).toBe(1);
  });
});

describe("mautic registration webhook", () => {
  const confirmed = {
    type: "INSERT",
    schema: "auth",
    table: "users",
    record: { email: "user@example.com", email_confirmed_at: "2026-12-23T00:00:00Z" },
  };

  function request(body: unknown, secret = "hook-secret"): Request {
    return new Request("https://worker.example/api/registration/mautic", {
      method: "POST",
      headers: { "content-type": "application/json", "x-mautic-webhook-secret": secret },
      body: JSON.stringify(body),
    });
  }

  it("denies a wrong or missing secret before reading the payload", async () => {
    const kv = fakeKv();
    const deps = { kv };
    const wrong = await handleMauticRegistrationWebhook(request(confirmed, "nope"), ENV, fakeCtx(), deps);
    expect(wrong.status).toBe(401);
    const missing = await handleMauticRegistrationWebhook(request(confirmed, ""), ENV, fakeCtx(), deps);
    expect(missing.status).toBe(401);
    expect(kv.store.size).toBe(0);
  });

  it("fails closed when no secret is configured", async () => {
    const kv = fakeKv();
    const response = await handleMauticRegistrationWebhook(request(confirmed), { ...ENV, MAUTIC_WEBHOOK_SECRET: "" }, fakeCtx(), { kv });
    expect(response.status).toBe(503);
    expect(kv.store.size).toBe(0);
  });

  it("rejects non-registration payloads", async () => {
    const kv = fakeKv();
    for (const body of [{ ...confirmed, table: "other" }, { ...confirmed, schema: "public" }, { ...confirmed, type: "DELETE" }, { nope: true }, { ...confirmed, record: { email: "bad" } }]) {
      const response = await handleMauticRegistrationWebhook(request(body), ENV, fakeCtx(), { kv });
      expect(response.status).toBe(400);
    }
    expect(kv.store.size).toBe(0);
  });

  it("acknowledges an unconfirmed registration without syncing it", async () => {
    const kv = fakeKv();
    const ctx = fakeCtx();
    const response = await handleMauticRegistrationWebhook(
      request({ ...confirmed, record: { email: "user@example.com", email_confirmed_at: null } }),
      ENV,
      ctx,
      { kv },
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ ok: true, queued: false });
    expect(kv.store.size).toBe(0);
    expect(ctx.pending).toHaveLength(0);
  });

  it("queues a confirmed registration and drains it", async () => {
    const kv = fakeKv();
    const ctx = fakeCtx();
    const fetchImpl = fakeFetch(({ url }) =>
      url.includes("/api/contacts?") ? json({ total: "0", contacts: {} }) : json({ contact: { id: 1, email: "user@example.com" } }, 201),
    );
    const response = await handleMauticRegistrationWebhook(request(confirmed), ENV, ctx, { kv, fetchImpl, now: () => NOW });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ ok: true, queued: true });
    await settle(ctx);
    expect(kv.store.size).toBe(0);
    expect(contactCalls(fetchImpl)).toHaveLength(2);
  });

  it("queues the first confirmation of an unconfirmed account", async () => {
    const kv = fakeKv();
    const ctx = fakeCtx();
    const fetchImpl = fakeFetch(({ url }) =>
      url.includes("/api/contacts?") ? json({ total: "0", contacts: {} }) : json({ contact: { id: 1, email: "user@example.com" } }, 201),
    );
    const firstConfirmation = {
      ...confirmed,
      type: "UPDATE",
      old_record: { email: "user@example.com", email_confirmed_at: null },
    };
    const response = await handleMauticRegistrationWebhook(request(firstConfirmation), ENV, ctx, { kv, fetchImpl, now: () => NOW });
    expect(await response.json()).toMatchObject({ ok: true, queued: true });
    await settle(ctx);
    expect(kv.store.size).toBe(0);
  });

  it("does not sync a repeated update from an existing, already-confirmed login", async () => {
    const kv = fakeKv();
    const ctx = fakeCtx();
    const fetchImpl = fakeFetch(() => json({}, 500));
    // Supabase emits this on every sign-in (last_sign_in_at), metadata edit, …
    const existingLogin = {
      ...confirmed,
      type: "UPDATE",
      record: { email: "user@example.com", email_confirmed_at: "2026-12-20T00:00:00Z" },
      old_record: { email: "user@example.com", email_confirmed_at: "2026-12-20T00:00:00Z" },
    };
    const response = await handleMauticRegistrationWebhook(request(existingLogin), ENV, ctx, { kv, fetchImpl, now: () => NOW });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ ok: true, queued: false, reason: "already_confirmed" });
    expect(kv.store.size).toBe(0);
    expect(ctx.pending).toHaveLength(0);
    expect(fetchImpl.calls).toHaveLength(0);
  });

  it("rejects an update without trusted old_record data", async () => {
    const kv = fakeKv();
    const withoutOld: Record<string, unknown> = { ...confirmed, type: "UPDATE" };
    const response = await handleMauticRegistrationWebhook(request(withoutOld), ENV, fakeCtx(), { kv });
    expect(response.status).toBe(400);
    expect(kv.store.size).toBe(0);
  });

  it("preserves the retry of the original registration across repeated updates", async () => {
    const kv = fakeKv();
    let clock = NOW;
    let mauticUp = false;
    const fetchImpl = fakeFetch(({ url }) => {
      if (url.includes("/api/contacts?")) return mauticUp ? json({ total: "0", contacts: {} }) : json({}, 503);
      return json({ contact: { id: 1, email: "user@example.com" } }, 201);
    });
    const firstConfirmation = {
      ...confirmed,
      type: "UPDATE",
      old_record: { email: "user@example.com", email_confirmed_at: null },
    };
    const firstCtx = fakeCtx();
    await handleMauticRegistrationWebhook(request(firstConfirmation), ENV, firstCtx, { kv, fetchImpl, now: () => clock });
    await settle(firstCtx);
    const key = [...kv.store.keys()][0];
    const pending = JSON.parse(kv.store.get(key) ?? "{}");
    expect(pending.attempts).toBe(1);
    expect(pending.nextAttemptAt).toBe(clock + 60_000);

    // A later repeated update must neither reset nor drop the pending retry.
    const repeatCtx = fakeCtx();
    const repeated = { ...firstConfirmation, old_record: { email: "user@example.com", email_confirmed_at: "2026-12-23T00:00:00Z" } };
    await handleMauticRegistrationWebhook(request(repeated), ENV, repeatCtx, { kv, fetchImpl, now: () => clock });
    await settle(repeatCtx);
    expect(JSON.parse(kv.store.get(key) ?? "{}")).toEqual(pending);

    mauticUp = true;
    clock = pending.nextAttemptAt;
    const drained = await drainMauticOutbox({ kv, env: ENV, fetchImpl, now: () => clock });
    expect(drained.succeeded).toBe(1);
    expect(kv.store.size).toBe(0);
  });

  it("stays inert for a confirmed, authenticated webhook while disabled", async () => {
    const kv = fakeKv();
    const ctx = fakeCtx();
    const fetchImpl = fakeFetch(() => json({}, 500));
    const response = await handleMauticRegistrationWebhook(
      request(confirmed),
      { ...ENV, MAUTIC_ONBOARDING_ENABLED: "false" },
      ctx,
      { kv, fetchImpl, now: () => NOW },
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ ok: true, queued: false });
    expect(kv.store.size).toBe(0);
    expect(ctx.pending).toHaveLength(0);
    expect(fetchImpl.calls).toHaveLength(0);
  });

  it("rejects a non-POST method", async () => {
    const response = await handleMauticRegistrationWebhook(
      new Request("https://worker.example/api/registration/mautic", { method: "GET" }),
      ENV,
      fakeCtx(),
      { kv: fakeKv() },
    );
    expect(response.status).toBe(405);
  });
});
describe("mautic authorized contact action", function () {
  it("applies tags and points to the caller contact, preserves existing tags and verifies readback", async function () {
    resetMauticTokenCache();
    const state = { tags: ["existing"], points: 10, created: [], contactAdds: [], pointAdds: 0 };
    const fetchImpl = fakeFetch(function (call) {
      if (call.url.includes("/api/contacts?")) {
        return json({ total: "1", contacts: { "7": { id: 7, email: "user@example.com" } } });
      }
      if (call.url.endsWith("/api/contacts/7") && call.method === "GET") {
        return json({
          contact: {
            id: 7,
            email: "user@example.com",
            fields: { all: { email: "user@example.com" } },
            tags: state.tags,
            points: state.points,
          },
        });
      }
      if (call.url.includes("/api/tags?")) {
        return json({ total: "0", tags: {} });
      }
      if (call.url.endsWith("/api/tags/new")) {
        const body = JSON.parse(call.body ?? "{}");
        state.created.push(body.tag);
        return json({ tag: { tag: body.tag } }, 201);
      }
      if (call.url.endsWith("/api/contacts/7/contact/add")) {
        const body = JSON.parse(call.body ?? "{}");
        state.contactAdds.push(body.tags);
        state.tags = body.tags;
        return json({ contact: { id: 7 } });
      }
      if (call.url.includes("/api/contacts/7/points/plus/5")) {
        state.pointAdds += 1;
        state.points += 5;
        return json({ contact: { id: 7 } });
      }
      return json({}, 500);
    });
    const result = await applyMauticContactAction(
      { googleSub: "google-sub", email: "User@Example.com", emailVerified: true, scopes: ["kompas.read", "kompas.mautic.write", "offline_access"] },
      { tags: ["product-tag"], points: 5 },
      ENV,
      { fetchImpl, now: function () { return NOW; }, log: function () {} },
    );
    expect(result.ok).toBe(true);
    expect(result.outcome).toBe("applied");
    expect(result.contactId).toBe(7);
    expect(result.tags.status).toBe("applied");
    expect(result.tags.existing).toEqual(["existing"]);
    expect(result.tags.added).toEqual(["product-tag"]);
    expect(result.tags.observed).toEqual(["existing", "product-tag"]);
    expect(result.points.status).toBe("applied");
    expect(result.points.before).toBe(10);
    expect(result.points.observedAfter).toBe(15);
    expect(result.reconciliationRequired).toBe(false);
    expect(state.created).toEqual(["product-tag"]);
    expect(state.contactAdds).toEqual([["existing", "product-tag"]]);
    expect(state.pointAdds).toBe(1);
    const contactCallsList = contactCalls(fetchImpl);
    expect(contactCallsList.filter(function (call) { return call.url.includes("/points/plus/"); }).length).toBe(1);
    expect(contactCallsList.filter(function (call) { return call.url.includes("/contact/add"); }).length).toBe(1);
    const exposed = contactCallsList.map(function (call) { return call.url; }).join(" ");
    expect(exposed).not.toContain("client-secret");
    expect(exposed).not.toContain("client-id");
  });

  it("does not rewrite existing tags or add points when only already present tags are requested", async function () {
    resetMauticTokenCache();
    const state = { tags: ["existing", "product-tag"], points: 10, contactAdds: 0, pointAdds: 0 };
    const fetchImpl = fakeFetch(function (call) {
      if (call.url.includes("/api/contacts?")) {
        return json({ total: "1", contacts: { "7": { id: 7, email: "user@example.com" } } });
      }
      if (call.url.endsWith("/api/contacts/7") && call.method === "GET") {
        return json({ contact: { id: 7, email: "user@example.com", tags: state.tags, points: state.points } });
      }
      if (call.url.endsWith("/api/contacts/7/contact/add")) {
        state.contactAdds += 1;
        return json({});
      }
      if (call.url.includes("/api/contacts/7/points/plus/")) {
        state.pointAdds += 1;
        return json({});
      }
      return json({}, 500);
    });
    const result = await applyMauticContactAction(
      { googleSub: "google-sub", email: "user@example.com", emailVerified: true, scopes: ["kompas.read", "kompas.mautic.write", "offline_access"] },
      { tags: ["Product-Tag"] },
      ENV,
      { fetchImpl, now: function () { return NOW; }, log: function () {} },
    );
    expect(result.ok).toBe(true);
    expect(result.outcome).toBe("applied");
    expect(result.tags.status).toBe("applied");
    expect(result.tags.added).toEqual([]);
    expect(result.tags.observed).toEqual(["existing", "product-tag"]);
    expect(result.points.status).toBe("not_requested");
    expect(state.contactAdds).toBe(0);
    expect(state.pointAdds).toBe(0);
  });

  it("denies missing or unverified grants and fails closed on missing or ambiguous contacts before any write", async function () {
    const noCalls = fakeFetch(function () { return json({}, 500); });
    const denied = await applyMauticContactAction(
      { googleSub: "google-sub", email: "user@example.com", emailVerified: false },
      { tags: ["product-tag"] },
      ENV,
      { fetchImpl: noCalls, now: function () { return NOW; }, log: function () {} },
    );
    expect(denied.ok).toBe(false);
    expect(denied.outcome).toBe("denied");
    expect(noCalls.calls.length).toBe(0);

    const noGrant = await applyMauticContactAction(
      { email: "user@example.com", emailVerified: true, scopes: ["kompas.read", "kompas.mautic.write", "offline_access"] },
      { tags: ["product-tag"] },
      ENV,
      { fetchImpl: noCalls, now: function () { return NOW; }, log: function () {} },
    );
    expect(noGrant.ok).toBe(false);
    expect(noGrant.outcome).toBe("denied");
    expect(noCalls.calls.length).toBe(0);

    const missingFetch = fakeFetch(function () { return json({ total: "0", contacts: {} }); });
    const missing = await applyMauticContactAction(
      { googleSub: "google-sub", email: "user@example.com", emailVerified: true, scopes: ["kompas.read", "kompas.mautic.write", "offline_access"] },
      { tags: ["product-tag"], points: 5 },
      ENV,
      { fetchImpl: missingFetch, now: function () { return NOW; }, log: function () {} },
    );
    expect(missing.ok).toBe(false);
    expect(missing.outcome).toBe("failed");
    expect(missing.reason).toBe("not_found");
    expect(contactCalls(missingFetch).filter(function (call) { return call.method !== "GET" || !call.url.includes("/api/contacts?"); }).length).toBe(0);

    const ambiguousFetch = fakeFetch(function () {
      return json({
        total: "2",
        contacts: {
          "7": { id: 7, email: "user@example.com" },
          "8": { id: 8, email: "user@example.com" },
        },
      });
    });
    const ambiguous = await applyMauticContactAction(
      { googleSub: "google-sub", email: "user@example.com", emailVerified: true, scopes: ["kompas.read", "kompas.mautic.write", "offline_access"] },
      { tags: ["product-tag"], points: 5 },
      ENV,
      { fetchImpl: ambiguousFetch, now: function () { return NOW; }, log: function () {} },
    );
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.reason).toBe("ambiguous");
    expect(contactCalls(ambiguousFetch).filter(function (call) { return call.method === "POST"; }).length).toBe(0);
  });

  it("returns an uncertain outcome on a points timeout without issuing a second write", async function () {
    resetMauticTokenCache();
    const state = { tags: ["existing"], points: 10, pointPosts: 0 };
    const fetchImpl = fakeFetch(function (call) {
      if (call.url.includes("/api/contacts?")) {
        return json({ total: "1", contacts: { "7": { id: 7, email: "user@example.com" } } });
      }
      if (call.url.endsWith("/api/contacts/7") && call.method === "GET") {
        return json({ contact: { id: 7, email: "user@example.com", tags: state.tags, points: state.points } });
      }
      if (call.url.includes("/api/contacts/7/points/plus/5")) {
        state.pointPosts += 1;
        state.points += 5;
        throw new Error("timeout");
      }
      return json({}, 500);
    });
    const result = await applyMauticContactAction(
      { googleSub: "google-sub", email: "user@example.com", emailVerified: true, scopes: ["kompas.read", "kompas.mautic.write", "offline_access"] },
      { points: 5 },
      ENV,
      { fetchImpl, now: function () { return NOW; }, log: function () {} },
    );
    expect(result.ok).toBe(false);
    expect(result.outcome).toBe("uncertain");
    expect(result.reconciliationRequired).toBe(true);
    expect(result.points.status).toBe("uncertain");
    expect(result.points.before).toBe(10);
    expect(result.points.observedAfter).toBe(15);
    expect(state.pointPosts).toBe(1);
    expect(contactCalls(fetchImpl).filter(function (call) { return call.url.includes("/points/plus/"); }).length).toBe(1);
    expect(result.message).toContain("Mautic");
  });

  it("stops before points when the tag write outcome is uncertain", async function () {
    resetMauticTokenCache();
    const state = { tags: ["existing"], points: 10, contactAdds: 0, pointPosts: 0 };
    const fetchImpl = fakeFetch(function (call) {
      if (call.url.includes("/api/contacts?")) {
        return json({ total: "1", contacts: { "7": { id: 7, email: "user@example.com" } } });
      }
      if (call.url.endsWith("/api/contacts/7") && call.method === "GET") {
        return json({ contact: { id: 7, email: "user@example.com", tags: state.tags, points: state.points } });
      }
      if (call.url.includes("/api/tags?")) {
        return json({ total: "1", tags: { "5": { id: 5, tag: "product-tag" } } });
      }
      if (call.url.endsWith("/api/contacts/7/contact/add")) {
        state.contactAdds += 1;
        throw new Error("timeout");
      }
      if (call.url.includes("/api/contacts/7/points/plus/")) {
        state.pointPosts += 1;
        return json({});
      }
      return json({}, 500);
    });
    const result = await applyMauticContactAction(
      { googleSub: "google-sub", email: "user@example.com", emailVerified: true, scopes: ["kompas.read", "kompas.mautic.write", "offline_access"] },
      { tags: ["product-tag"], points: 5 },
      ENV,
      { fetchImpl, now: function () { return NOW; }, log: function () {} },
    );
    expect(result.ok).toBe(false);
    expect(result.outcome).toBe("uncertain");
    expect(result.reconciliationRequired).toBe(true);
    expect(result.tags.status).toBe("uncertain");
    expect(result.points.status).toBe("not_attempted");
    expect(state.contactAdds).toBe(1);
    expect(state.pointPosts).toBe(0);
  });

  it("returns uncertain when the additive points readback does not match", async function () {
    resetMauticTokenCache();
    const state = { tags: ["existing"], points: 10, pointPosts: 0 };
    const fetchImpl = fakeFetch(function (call) {
      if (call.url.includes("/api/contacts?")) {
        return json({ total: "1", contacts: { "7": { id: 7, email: "user@example.com" } } });
      }
      if (call.url.endsWith("/api/contacts/7") && call.method === "GET") {
        return json({ contact: { id: 7, email: "user@example.com", tags: state.tags, points: state.points } });
      }
      if (call.url.includes("/api/contacts/7/points/plus/5")) {
        state.pointPosts += 1;
        return json({ contact: { id: 7 } });
      }
      return json({}, 500);
    });
    const result = await applyMauticContactAction(
      { googleSub: "google-sub", email: "user@example.com", emailVerified: true, scopes: ["kompas.read", "kompas.mautic.write", "offline_access"] },
      { points: 5 },
      ENV,
      { fetchImpl, now: function () { return NOW; }, log: function () {} },
    );
    expect(result.ok).toBe(false);
    expect(result.outcome).toBe("uncertain");
    expect(result.points.status).toBe("uncertain");
    expect(result.points.before).toBe(10);
    expect(result.points.observedAfter).toBe(10);
    expect(state.pointPosts).toBe(1);
  });
});
describe("mautic contact action scope denial", function () {
  it("denies read-only, missing and wrong scopes before any Mautic request", async function () {
    const grants = [
      { googleSub: "google-sub", email: "user@example.com", emailVerified: true, scopes: ["kompas.read", "offline_access"] },
      { googleSub: "google-sub", email: "user@example.com", emailVerified: true },
      { googleSub: "google-sub", email: "user@example.com", emailVerified: true, scopes: [] },
      { googleSub: "google-sub", email: "user@example.com", emailVerified: true, scopes: ["kompas.read", "kompas.mautic.read"] },
      { googleSub: "google-sub", email: "user@example.com", emailVerified: true, scopes: "kompas.mautic.write" },
    ];
    for (const grant of grants) {
      const fetchImpl = fakeFetch(function () { return json({}, 500); });
      const result = await applyMauticContactAction(
        grant,
        { tags: ["product-tag"], points: 5 },
        ENV,
        { fetchImpl, now: function () { return NOW; }, log: function () {} },
      );
      expect(result.ok).toBe(false);
      expect(result.outcome).toBe("denied");
      expect(result.reason).toBe("insufficient_scope");
      expect(fetchImpl.calls.length).toBe(0);
    }
  });
});
