import { describe, it, expect } from "vitest";
import type { KVNamespace } from "@cloudflare/workers-types";
import {
  MAUTIC_OUTBOX_PREFIX,
  drainMauticOutbox,
  enqueueMauticContact,
  handleMauticRegistrationWebhook,
  maskEmail,
  mauticContactKey,
  normalizeEmail,
  upsertMauticContact,
  type MauticEnv,
} from "./mautic";

const NOW = 1_800_000_000_000;
const CONFIG = { baseUrl: "https://mautic.example", authorization: "Basic dXNlcjpwYXNz" };

const ENV: MauticEnv = {
  MAUTIC_ONBOARDING_ENABLED: "true",
  MAUTIC_BASE_URL: "https://mautic.example",
  MAUTIC_USERNAME: "user",
  MAUTIC_PASSWORD: "pass",
  MAUTIC_WEBHOOK_SECRET: "hook-secret",
};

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

function fakeFetch(handler: (call: { url: string; method: string; body?: string }) => Response) {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const impl = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { url: String(input), method: String(init.method ?? "GET"), body: init.body as string | undefined };
    calls.push(call);
    return handler(call);
  };
  return Object.assign(impl, { calls }) as unknown as typeof fetch & { calls: typeof calls };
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
    expect(fetchImpl.calls.map((call) => call.method)).toEqual(["GET", "POST"]);
    expect(JSON.parse(fetchImpl.calls[1].body ?? "{}")).toEqual({ email: "user@example.com" });
  });

  it("treats an existing contact as success without a second write", async () => {
    const fetchImpl = fakeFetch(({ url }) =>
      url.includes("/api/contacts?") ? json({ total: "1", contacts: { "7": { id: 7, email: "user@example.com" } } }) : json({}, 500),
    );
    const result = await upsertMauticContact("user@example.com", CONFIG, fetchImpl);
    expect(result).toMatchObject({ ok: true, action: "existing" });
    expect(fetchImpl.calls).toHaveLength(1);
  });

  it("never creates blind when the dedupe search fails", async () => {
    const fetchImpl = fakeFetch(() => json({}, 500));
    const result = await upsertMauticContact("user@example.com", CONFIG, fetchImpl);
    expect(result).toMatchObject({ ok: false, retryable: true, status: 500 });
    expect(fetchImpl.calls).toHaveLength(1);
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
      expect(fetchImpl.calls).toHaveLength(1);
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
    expect(fetchImpl.calls).toHaveLength(1);
  });

  it("never accepts a returned contact whose normalized e-mail differs", async () => {
    const fetchImpl = fakeFetch(() =>
      json({ total: "1", contacts: { "7": { id: 7, fields: { all: [{ alias: "email", value: "Other@Example.com " }] } } } }),
    );
    const result = await upsertMauticContact("user@example.com", CONFIG, fetchImpl);
    expect(result).toMatchObject({ ok: false, retryable: true, reason: "mismatch" });
    expect(fetchImpl.calls).toHaveLength(1);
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
    expect(fetchImpl.calls.filter((call) => call.method === "POST")).toHaveLength(0);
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
    const callsBefore = fetchImpl.calls.length;
    const early = await drainMauticOutbox({ kv, env: ENV, fetchImpl, now: () => clock });
    expect(early.attempted).toBe(1);
    expect(fetchImpl.calls.length).toBe(callsBefore);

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
    const unconfigured = await drainMauticOutbox({ kv, env: { ...ENV, MAUTIC_PASSWORD: "" }, fetchImpl, now: () => NOW });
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
    expect(fetchImpl.calls).toHaveLength(2);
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
