// mautic.ts
// Server-side Mautic contact upsert for verified Product registrations.
//
// This revives the inert Mautic client that lived in this worker before the
// repository reduction (see git history, KOMAA-786) and adds the durable
// retry the current task requires: a failed upsert is kept in the worker's KV
// under a deterministic per-e-mail key and retried with exponential backoff by
// the scheduled handler. Contact creation is NOT marketing consent: the
// integration never assigns segments, never tags, never sends e-mail and
// never touches unsubscribe/suppression state, which stays native to Mautic.
//
// Entries carry the normalized e-mail only (minimal data). Logs always mask
// it. Credentials come from server-side worker secrets, never from source.
//
// MAUTIC_ONBOARDING_ENABLED=false (default): zero requests, zero writes.

export interface MauticEnv {
  MAUTIC_ONBOARDING_ENABLED?: string;
  MAUTIC_BASE_URL?: string;
  MAUTIC_USERNAME?: string;
  MAUTIC_PASSWORD?: string;
  MAUTIC_WEBHOOK_SECRET?: string;
}

export interface MauticDeps {
  kv: KVNamespace;
  env: MauticEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (...args: unknown[]) => void;
}

interface MauticOutboxEntry {
  email: string;
  attempts: number;
  nextAttemptAt: number;
  updatedAt: number;
}

export interface MauticUpsertResult {
  ok: boolean;
  /** Failed attempts are worth repeating later (network, timeout, 429, 5xx). */
  retryable: boolean;
  status: number;
  action?: "existing" | "created";
}

export interface MauticDrainResult {
  attempted: number;
  succeeded: number;
  retried: number;
  dropped: number;
  skipped: "disabled" | "unconfigured" | null;
}

export const MAUTIC_OUTBOX_PREFIX = "mautic:contact:";
const MAX_ATTEMPTS = 12;
const DRAIN_LIMIT = 25;
const TIMEOUT_MS = 5_000;
// 1 min, 5 min, 15 min, 1 h, then 6 h forever; a Mautic cold start or outage
// is covered for days without hammering it.
const BACKOFF_MS = [60_000, 300_000, 900_000, 3_600_000, 21_600_000];

export function isMauticEnabled(env: MauticEnv): boolean {
  return env.MAUTIC_ONBOARDING_ENABLED === "true";
}

function backoffMs(attempts: number): number {
  const index = Math.min(Math.max(attempts, 1) - 1, BACKOFF_MS.length - 1);
  return BACKOFF_MS[index];
}

export function normalizeEmail(email: unknown): string | null {
  if (typeof email !== "string") return null;
  const clean = email.trim().toLowerCase();
  if (clean.length === 0 || clean.length > 254 || /\s/.test(clean)) return null;
  const [local, domain] = clean.split("@");
  if (!local || !domain || !domain.includes(".")) return null;
  return clean;
}

export function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!domain) return "***";
  const masked = local.length <= 2 ? "**" : local[0] + "*".repeat(local.length - 2) + local[local.length - 1];
  return `${masked}@${domain}`;
}

interface MauticConfig {
  baseUrl: string;
  authorization: string;
}

function mauticConfig(env: MauticEnv): MauticConfig | null {
  const base = (env.MAUTIC_BASE_URL ?? "").trim().replace(/\/+$/, "");
  const username = env.MAUTIC_USERNAME ?? "";
  const password = env.MAUTIC_PASSWORD ?? "";
  if (!base || !username || !password) return null;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return { baseUrl: base, authorization: `Basic ${btoa(`${username}:${password}`)}` };
}

// Deterministic key: concurrent events for one e-mail collapse into one
// outbox entry, and the upsert itself is idempotent by Mautic's unique e-mail.
export async function mauticContactKey(email: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(email));
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${MAUTIC_OUTBOX_PREFIX}${hex}`;
}

async function readEntry(kv: KVNamespace, key: string): Promise<MauticOutboxEntry | null> {
  const raw = await kv.get(key);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as MauticOutboxEntry;
    if (normalizeEmail(parsed?.email) !== parsed.email) return null;
    return {
      email: parsed.email,
      attempts: Number.isFinite(parsed.attempts) && parsed.attempts > 0 ? parsed.attempts : 0,
      nextAttemptAt: Number.isFinite(parsed.nextAttemptAt) ? parsed.nextAttemptAt : 0,
      updatedAt: Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

export async function enqueueMauticContact(
  kv: KVNamespace,
  email: unknown,
  now: () => number = Date.now,
): Promise<string | null> {
  const normalized = normalizeEmail(email);
  if (!normalized) return null;
  const key = await mauticContactKey(normalized);
  const existing = await readEntry(kv, key);
  const entry: MauticOutboxEntry = {
    email: normalized,
    // Keep an in-flight backoff: a repeated registration must not reset it.
    attempts: existing?.attempts ?? 0,
    nextAttemptAt: existing && existing.nextAttemptAt > now() ? existing.nextAttemptAt : now(),
    updatedAt: now(),
  };
  await kv.put(key, JSON.stringify(entry));
  return key;
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Response | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Idempotent find-then-create by normalized e-mail. A failed dedupe search
 * never falls through to a blind create, which could fork a duplicate contact.
 */
export async function upsertMauticContact(
  email: unknown,
  config: MauticConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<MauticUpsertResult> {
  const normalized = normalizeEmail(email);
  if (!normalized) return { ok: false, retryable: false, status: 0 };
  const headers = { authorization: config.authorization, accept: "application/json" };

  const search = await fetchWithTimeout(
    fetchImpl,
    `${config.baseUrl}/api/contacts?search=email:${encodeURIComponent(normalized)}&limit=1`,
    { headers },
  );
  if (!search) return { ok: false, retryable: true, status: 0 };
  if (search.status === 429 || search.status >= 500) {
    return { ok: false, retryable: true, status: search.status };
  }
  if (!search.ok) return { ok: false, retryable: false, status: search.status };

  const found = (await search.json().catch(() => null)) as {
    total?: string | number;
    contacts?: Record<string, { id?: number }>;
  } | null;
  const existingId = Number(Object.keys(found?.contacts ?? {})[0]);
  if (String(found?.total ?? "") !== "0" && Number.isFinite(existingId)) {
    // Nothing to update: the entry carries e-mail only and consent is never
    // inferred here, so an existing contact is already the desired state.
    return { ok: true, retryable: false, status: search.status, action: "existing" };
  }

  const created = await fetchWithTimeout(fetchImpl, `${config.baseUrl}/api/contacts/new`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ email: normalized }),
  });
  if (!created) return { ok: false, retryable: true, status: 0 };
  if (created.status === 429 || created.status >= 500) {
    return { ok: false, retryable: true, status: created.status };
  }
  if (!created.ok) return { ok: false, retryable: false, status: created.status };
  return { ok: true, retryable: false, status: created.status, action: "created" };
}

async function attemptKey(
  kv: KVNamespace,
  key: string,
  config: MauticConfig,
  deps: { fetchImpl: typeof fetch; now: () => number; log: (...args: unknown[]) => void },
): Promise<"succeeded" | "retried" | "dropped" | "skipped"> {
  const entry = await readEntry(kv, key);
  if (!entry) {
    await kv.delete(key);
    return "dropped";
  }
  if (entry.nextAttemptAt > deps.now()) return "skipped";

  const result = await upsertMauticContact(entry.email, config, deps.fetchImpl);
  if (result.ok) {
    await kv.delete(key);
    deps.log(`mautic: contact ${result.action ?? "synced"} for ${maskEmail(entry.email)}`);
    return "succeeded";
  }
  if (!result.retryable) {
    await kv.delete(key);
    deps.log(`mautic: permanent failure ${result.status} for ${maskEmail(entry.email)}, dropping`);
    return "dropped";
  }
  const attempts = entry.attempts + 1;
  if (attempts >= MAX_ATTEMPTS) {
    await kv.delete(key);
    deps.log(`mautic: giving up after ${attempts} attempts for ${maskEmail(entry.email)}`);
    return "dropped";
  }
  const next: MauticOutboxEntry = {
    email: entry.email,
    attempts,
    nextAttemptAt: deps.now() + backoffMs(attempts),
    updatedAt: deps.now(),
  };
  await kv.put(key, JSON.stringify(next));
  deps.log(`mautic: retry ${attempts} for ${maskEmail(entry.email)} after status ${result.status}`);
  return "retried";
}

/** Drains due outbox entries; the scheduled handler owns the periodic call. */
export async function drainMauticOutbox(deps: MauticDeps): Promise<MauticDrainResult> {
  const result: MauticDrainResult = {
    attempted: 0,
    succeeded: 0,
    retried: 0,
    dropped: 0,
    skipped: null,
  };
  if (!isMauticEnabled(deps.env)) return { ...result, skipped: "disabled" };
  const config = mauticConfig(deps.env);
  if (!config) return { ...result, skipped: "unconfigured" };

  const log = deps.log ?? console.log;
  const now = deps.now ?? Date.now;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const list = await deps.kv.list({ prefix: MAUTIC_OUTBOX_PREFIX, limit: DRAIN_LIMIT });
  for (const { name } of list.keys) {
    result.attempted += 1;
    const outcome = await attemptKey(deps.kv, name, config, { fetchImpl, now, log });
    if (outcome === "succeeded") result.succeeded += 1;
    else if (outcome === "retried") result.retried += 1;
    else if (outcome === "dropped") result.dropped += 1;
  }
  return result;
}

/**
 * Registration entry point: enqueue, then try this one entry immediately so a
 * healthy Mautic is updated promptly instead of on the next tick.
 */
async function enqueueAndAttempt(
  email: string,
  env: MauticEnv,
  ctx: Pick<ExecutionContext, "waitUntil">,
  deps: { kv: KVNamespace; fetchImpl?: typeof fetch; now?: () => number },
): Promise<boolean> {
  // The only gate: disabled means zero KV writes and zero Mautic requests,
  // whatever else is configured.
  if (!isMauticEnabled(env)) return false;
  const config = mauticConfig(env);
  if (!config) return false;
  const now = deps.now ?? Date.now;
  const key = await enqueueMauticContact(deps.kv, email, now);
  if (!key) return false;
  ctx.waitUntil(
    attemptKey(deps.kv, key, config, {
      fetchImpl: deps.fetchImpl ?? fetch,
      now,
      log: console.log,
    }).catch(() => undefined),
  );
  return true;
}

function constantTimeEqual(left: string, right: string): boolean {
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    diff |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return diff === 0;
}

const MAX_WEBHOOK_BODY_BYTES = 64 * 1024;

interface SupabaseUserRecord {
  email?: unknown;
  email_confirmed_at?: unknown;
  confirmed_at?: unknown;
}

function confirmationTime(record: SupabaseUserRecord | null | undefined): string | null {
  const value = record?.email_confirmed_at ?? record?.confirmed_at;
  return typeof value === "string" && value !== "" ? value : null;
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/**
 * Supabase registration webhook (`auth.users` insert/update). The caller must
 * present MAUTIC_WEBHOOK_SECRET; the payload is accepted only for a confirmed
 * e-mail on the auth.users table.
 *
 * Only the transition into a confirmed account is a registration signal: an
 * INSERT that is already confirmed, or the UPDATE that first sets the
 * confirmation (old_record unconfirmed). Supabase also emits UPDATE events on
 * every later change (last_sign_in_at on each login, metadata, ...), which are
 * NOT new registrations and must not enqueue again or reset a pending retry.
 */
export async function handleMauticRegistrationWebhook(
  request: Request,
  env: MauticEnv,
  ctx: Pick<ExecutionContext, "waitUntil">,
  deps: { kv: KVNamespace; fetchImpl?: typeof fetch; now?: () => number },
): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
  }
  const secret = env.MAUTIC_WEBHOOK_SECRET ?? "";
  if (!secret) return jsonResponse({ ok: false }, 503);
  const presented = request.headers.get("x-mautic-webhook-secret") ?? "";
  if (!constantTimeEqual(presented, secret)) return jsonResponse({ ok: false }, 401);

  const raw = await request.text();
  if (raw.length > MAX_WEBHOOK_BODY_BYTES) return jsonResponse({ ok: false }, 413);
  let payload: {
    type?: unknown;
    schema?: unknown;
    table?: unknown;
    record?: SupabaseUserRecord;
    old_record?: SupabaseUserRecord;
  };
  try {
    payload = JSON.parse(raw);
  } catch {
    return jsonResponse({ ok: false }, 400);
  }
  const type = payload?.type;
  if (
    payload?.schema !== "auth" ||
    payload?.table !== "users" ||
    (type !== "INSERT" && type !== "UPDATE")
  ) {
    return jsonResponse({ ok: false }, 400);
  }
  const email = normalizeEmail(payload.record?.email);
  if (!email) return jsonResponse({ ok: false }, 400);
  if (!confirmationTime(payload.record)) {
    return jsonResponse({ ok: true, queued: false, reason: "unconfirmed" }, 202);
  }
  if (type === "UPDATE") {
    // A missing old_record is not a trusted confirmation transition.
    if (!payload.old_record || typeof payload.old_record !== "object") {
      return jsonResponse({ ok: false }, 400);
    }
    if (confirmationTime(payload.old_record)) {
      return jsonResponse({ ok: true, queued: false, reason: "already_confirmed" }, 202);
    }
  }

  const queued = await enqueueAndAttempt(email, env, ctx, deps);
  return jsonResponse({ ok: true, queued }, 202);
}
