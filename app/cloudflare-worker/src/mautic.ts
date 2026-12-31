import { canonicalContactEmail, hasMauticContactWriteScope, type VerifiedGrant } from "./identity";
// mautic.ts
// Server-side Mautic contact upsert for verified Product registrations.
//
// This revives the inert Mautic client that lived in this worker before the
// repository reduction (see git history, KOMAA-786) and adds the durable
// retry the current task requires: a failed upsert is kept in the worker's KV
// under a deterministic per-e-mail key and retried with exponential backoff by
// the scheduled handler. Contact creation is NOT marketing consent: the
// integration never assigns segments automatically, never sends e-mail and
// never touches unsubscribe/suppression state, which stays native to Mautic.
//
// Entries carry the normalized e-mail only (minimal data). Logs always mask
// it. Credentials come from server-side worker secrets, never from source.
//
// Authentication is Mautic's native OAuth2 client_credentials grant: the
// worker exchanges MAUTIC_CLIENT_ID/MAUTIC_CLIENT_SECRET for a bearer token at
// /oauth/v2/token and reuses it only until shortly before its expiry. Basic
// authentication is deliberately not used (it is disabled on the Mautic host).
//
// MAUTIC_ONBOARDING_ENABLED=false (default): zero requests, zero writes.

export interface MauticEnv {
  MAUTIC_ONBOARDING_ENABLED?: string;
  MAUTIC_BASE_URL?: string;
  MAUTIC_CLIENT_ID?: string;
  MAUTIC_CLIENT_SECRET?: string;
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
  /** PII-free diagnosis of a fail-closed result. */
  reason?: "malformed" | "ambiguous" | "mismatch" | "create_unverified" | "token";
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
  clientId: string;
  clientSecret: string;
}

function mauticConfig(env: MauticEnv): MauticConfig | null {
  const base = (env.MAUTIC_BASE_URL ?? "").trim().replace(/\/+$/, "");
  const clientId = (env.MAUTIC_CLIENT_ID ?? "").trim();
  const clientSecret = env.MAUTIC_CLIENT_SECRET ?? "";
  if (!base || !clientId || !clientSecret) return null;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  return { baseUrl: base, clientId, clientSecret };
}

interface CachedMauticToken {
  token: string;
  expiresAt: number;
}

// A token is reused until shortly before Mautic's expiry, then exchanged again.
// The cache lives in the worker isolate only; it never leaves memory.
const TOKEN_EXPIRY_SKEW_MS = 30_000;
const tokenCache = new Map<string, CachedMauticToken>();

function tokenCacheKey(config: MauticConfig): string {
  return `${config.baseUrl}\n${config.clientId}\n${config.clientSecret}`;
}

/** Test hook: start from a cold worker with no cached token. */
export function resetMauticTokenCache(): void {
  tokenCache.clear();
}

interface MauticFailure {
  retryable: boolean;
  status: number;
  reason?: "token";
}

type MauticToken = { ok: true; token: string } | ({ ok: false } & MauticFailure);

/**
 * Exchanges the client credentials for a bearer token and caches it until its
 * expiry. Missing, malformed or rejected responses fail closed: no API request
 * is made with a token that Mautic did not prove.
 */
async function requestMauticToken(
  config: MauticConfig,
  fetchImpl: typeof fetch,
  now: () => number,
): Promise<MauticToken> {
  const form = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: config.clientId,
    client_secret: config.clientSecret,
  });
  const response = await fetchWithTimeout(fetchImpl, `${config.baseUrl}/oauth/v2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: form.toString(),
  });
  if (!response) return { ok: false, retryable: true, status: 0 };
  if (response.status === 429 || response.status >= 500) {
    return { ok: false, retryable: true, status: response.status };
  }
  if (!response.ok) return { ok: false, retryable: false, status: response.status };
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, retryable: true, status: response.status };
  }
  const record = (body && typeof body === "object" ? body : {}) as {
    access_token?: unknown;
    expires_in?: unknown;
    token_type?: unknown;
  };
  const token = typeof record.access_token === "string" ? record.access_token.trim() : "";
  const expiresIn = typeof record.expires_in === "number" ? record.expires_in : Number.NaN;
  const tokenType = record.token_type;
  if (!token || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    return { ok: false, retryable: true, status: response.status };
  }
  if (tokenType !== undefined && tokenType !== null && String(tokenType).toLowerCase() !== "bearer") {
    return { ok: false, retryable: true, status: response.status };
  }
  const ttl = expiresIn * 1000;
  const skew = Math.min(TOKEN_EXPIRY_SKEW_MS, ttl / 10);
  tokenCache.set(tokenCacheKey(config), { token, expiresAt: now() + ttl - skew });
  return { ok: true, token };
}

async function mauticToken(
  config: MauticConfig,
  fetchImpl: typeof fetch,
  now: () => number,
): Promise<MauticToken> {
  const cached = tokenCache.get(tokenCacheKey(config));
  if (cached && cached.expiresAt > now()) return { ok: true, token: cached.token };
  return requestMauticToken(config, fetchImpl, now);
}

type MauticResponse = { response: Response } | { failure: MauticFailure };

/**
 * Authorized GET/POST: attaches the bearer token and, when Mautic rejects it
 * with 401, drops the cached token and retries exactly once with a fresh one.
 * The loop is bounded, so an expired or revoked token can never spin.
 */
async function authorizedMauticFetch(
  fetchImpl: typeof fetch,
  config: MauticConfig,
  now: () => number,
  url: string,
  init: RequestInit = {},
): Promise<MauticResponse> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const token = await mauticToken(config, fetchImpl, now);
    if (!token.ok) return { failure: { retryable: token.retryable, status: token.status, reason: "token" } };
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token.token}`);
    headers.set("accept", "application/json");
    const response = await fetchWithTimeout(fetchImpl, url, { ...init, headers });
    if (!response) return { failure: { retryable: true, status: 0 } };
    if (response.status !== 401) return { response };
    tokenCache.delete(tokenCacheKey(config));
    if (attempt === 1) return { failure: { retryable: false, status: 401 } };
  }
  return { failure: { retryable: false, status: 401 } };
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

interface MauticContactPayload {
  id?: unknown;
  email?: unknown;
  fields?: unknown;
}

/** Normalized e-mail from a Mautic contact payload in any documented shape. */
function contactEmail(contact: MauticContactPayload | null | undefined): string | null {
  if (!contact || typeof contact !== "object") return null;
  const raw: unknown[] = [];
  // Mautic 7 returns fields.all as an alias-keyed object; older payloads use
  // an alias/value array or a top-level e-mail. Any conflicting or malformed
  // e-mail field fails closed instead of guessing.
  if (contact.email !== undefined && contact.email !== null) raw.push(contact.email);
  const fields = contact.fields;
  if (fields && typeof fields === "object") {
    const all = (fields as { all?: unknown }).all;
    if (Array.isArray(all)) {
      for (const field of all) {
        if (field && typeof field === "object" && (field as { alias?: unknown }).alias === "email") {
          raw.push((field as { value?: unknown }).value);
        }
      }
    } else if (all && typeof all === "object") {
      if (Object.prototype.hasOwnProperty.call(all, "email")) raw.push((all as { email?: unknown }).email);
    } else if (all !== undefined && all !== null) {
      return null;
    }
    const direct = (fields as { email?: unknown }).email;
    if (direct !== undefined && direct !== null) raw.push(direct);
  }
  if (raw.length === 0) return null;
  const normalized = raw.map((value) => normalizeEmail(value));
  if (normalized.some((value) => value === null)) return null;
  const unique = new Set(normalized);
  if (unique.size !== 1) return null;
  return normalized[0] ?? null;
}

type ContactSearch =
  | { kind: "none" }
  | { kind: "one"; id: number }
  | { kind: "invalid"; reason: "malformed" | "ambiguous" | "mismatch" };

/**
 * Strict parser for the dedupe search. A malformed or ambiguous body is never
 * treated as "no contact" (that would issue a blind create), and the single
 * returned contact must carry exactly the normalized e-mail.
 */
async function parseContactSearch(response: Response, expectedEmail: string): Promise<ContactSearch> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { kind: "invalid", reason: "malformed" };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { kind: "invalid", reason: "malformed" };
  }
  const totalRaw = (body as { total?: unknown }).total;
  const total =
    typeof totalRaw === "number"
      ? totalRaw
      : typeof totalRaw === "string" && /^\d+$/.test(totalRaw.trim())
        ? Number(totalRaw.trim())
        : NaN;
  if (!Number.isInteger(total) || total < 0) return { kind: "invalid", reason: "malformed" };
  const contactsRaw = (body as { contacts?: unknown }).contacts;
  if (
    contactsRaw !== undefined &&
    contactsRaw !== null &&
    (typeof contactsRaw !== "object" || Array.isArray(contactsRaw))
  ) {
    return { kind: "invalid", reason: "malformed" };
  }
  const entries = Object.entries((contactsRaw ?? {}) as Record<string, MauticContactPayload>);
  if (total === 0) {
    return entries.length === 0 ? { kind: "none" } : { kind: "invalid", reason: "malformed" };
  }
  if (total > 1 || entries.length > 1) return { kind: "invalid", reason: "ambiguous" };
  if (entries.length !== 1) return { kind: "invalid", reason: "malformed" };
  const [key, contact] = entries[0];
  const id = Number(contact?.id ?? key);
  if (!Number.isInteger(id) || id <= 0) return { kind: "invalid", reason: "malformed" };
  if (contactEmail(contact) !== expectedEmail) return { kind: "invalid", reason: "mismatch" };
  return { kind: "one", id };
}

/**
 * The create response must prove the contact id and our exact e-mail. When it
 * does not, the failure stays retryable: the next attempt's search is the
 * readback and finds the contact instead of creating a second one.
 */
async function parseCreatedContact(response: Response, expectedEmail: string): Promise<number | null> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return null;
  }
  const contact = (body as { contact?: MauticContactPayload } | null)?.contact;
  const id = Number(contact?.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  if (contactEmail(contact) !== expectedEmail) return null;
  return id;
}

/**
 * Idempotent find-then-create by normalized e-mail. A failed, malformed or
 * ambiguous dedupe search never falls through to a blind create, which could
 * fork a duplicate contact.
 */
export async function upsertMauticContact(
  email: unknown,
  config: MauticConfig,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): Promise<MauticUpsertResult> {
  const normalized = normalizeEmail(email);
  if (!normalized) return { ok: false, retryable: false, status: 0 };

  const search = await authorizedMauticFetch(
    fetchImpl,
    config,
    now,
    `${config.baseUrl}/api/contacts?search=email:${encodeURIComponent(normalized)}&limit=1`,
  );
  if ("failure" in search) return { ok: false, ...search.failure };
  const searchResponse = search.response;
  if (searchResponse.status === 429 || searchResponse.status >= 500) {
    return { ok: false, retryable: true, status: searchResponse.status };
  }
  if (!searchResponse.ok) return { ok: false, retryable: false, status: searchResponse.status };

  const parsed = await parseContactSearch(searchResponse, normalized);
  if (parsed.kind === "invalid") {
    return { ok: false, retryable: true, status: searchResponse.status, reason: parsed.reason };
  }
  if (parsed.kind === "one") {
    // Nothing to update: the entry carries e-mail only and consent is never
    // inferred here, so an existing contact is already the desired state.
    return { ok: true, retryable: false, status: searchResponse.status, action: "existing" };
  }

  const created = await authorizedMauticFetch(fetchImpl, config, now, `${config.baseUrl}/api/contacts/new`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: normalized }),
  });
  if ("failure" in created) return { ok: false, ...created.failure };
  const createdResponse = created.response;
  if (createdResponse.status === 429 || createdResponse.status >= 500) {
    return { ok: false, retryable: true, status: createdResponse.status };
  }
  if (!createdResponse.ok) return { ok: false, retryable: false, status: createdResponse.status };
  const createdId = await parseCreatedContact(createdResponse, normalized);
  if (createdId === null) {
    return { ok: false, retryable: true, status: createdResponse.status, reason: "create_unverified" };
  }
  return { ok: true, retryable: false, status: createdResponse.status, action: "created" };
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

  const result = await upsertMauticContact(entry.email, config, deps.fetchImpl, deps.now);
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
  deps.log(`mautic: retry ${attempts} for ${maskEmail(entry.email)} after status ${result.status}${result.reason ? ` (${result.reason})` : ""}`);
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
interface MauticActionContact {
  id: number;
  email: string | null;
  tags: string[];
  points: number | null;
}

export interface MauticContactActionResult {
  ok: boolean;
  outcome: "applied" | "failed" | "uncertain" | "denied";
  reason: string | null;
  contactId: number | null;
  tags: {
    requested: string[];
    added: string[];
    existing: string[];
    observed: string[];
    status: string;
  };
  points: {
    requested: number | null;
    before: number | null;
    observedAfter: number | null;
    status: string;
  };
  reconciliationRequired: boolean;
  message: string;
}

interface MauticReadResult {
  ok: boolean;
  contact: MauticActionContact | null;
  status: number;
  reason: string | null;
}

interface EnsureTagsResult {
  ok: boolean;
  uncertain: boolean;
  status: number;
  reason: string | null;
}

interface TagApplyResult {
  ok: boolean;
  uncertain: boolean;
  status: string;
  added: string[];
  latest: MauticActionContact | null;
  observed: string[];
  reason: string | null;
}

interface PointsApplyResult {
  status: string;
  before: number | null;
  observedAfter: number | null;
  reason: string | null;
}

function newActionResult(
  outcome: MauticContactActionResult["outcome"],
  reason: string | null,
  message: string,
): MauticContactActionResult {
  return {
    ok: outcome === "applied",
    outcome,
    reason,
    contactId: null,
    tags: { requested: [], added: [], existing: [], observed: [], status: "not_requested" },
    points: { requested: null, before: null, observedAfter: null, status: "not_requested" },
    reconciliationRequired: outcome === "uncertain",
    message,
  };
}

function validActionTag(tag: string): boolean {
  for (const ch of tag) {
    const code = ch.codePointAt(0) ?? 0;
    if (Math.min(code, 31) === code || code === 127) return false;
  }
  return true;
}

function normalizeActionTags(raw: unknown): { ok: boolean; tags: string[] } {
  if (raw === undefined || raw === null) return { ok: true, tags: [] };
  if (!Array.isArray(raw) || Math.min(raw.length, 20) !== raw.length) return { ok: false, tags: [] };
  const tags: string[] = [];
  const keys: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return { ok: false, tags: [] };
    const tag = item.trim();
    if (Math.min(tag.length, 1) !== 1 || Math.max(tag.length, 100) !== 100) return { ok: false, tags: [] };
    if (!validActionTag(tag)) return { ok: false, tags: [] };
    const key = tag.toLowerCase();
    if (!keys.includes(key)) {
      keys.push(key);
      tags.push(tag);
    }
  }
  return { ok: true, tags };
}

function normalizeActionPoints(raw: unknown): { ok: boolean; points: number | null } {
  if (raw === undefined || raw === null) return { ok: true, points: null };
  if (typeof raw !== "number" || !Number.isInteger(raw)) return { ok: false, points: null };
  if (Math.min(Math.max(raw, 1), 1000) !== raw) return { ok: false, points: null };
  return { ok: true, points: raw };
}

function parseActionPoints(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isInteger(raw)) return raw;
  if (typeof raw === "string" && /^-?\d+$/.test(raw.trim())) return Number(raw.trim());
  return null;
}

function parseContactTags(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return [];
  const entries: unknown[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) entries.push(item);
  } else if (typeof raw === "object") {
    for (const value of Object.values(raw as { [key: string]: unknown })) entries.push(value);
  } else {
    return null;
  }
  const tags: string[] = [];
  const keys: string[] = [];
  for (const entry of entries) {
    let name: unknown = entry;
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const record = entry as { tag?: unknown; name?: unknown };
      name = record.tag ?? record.name;
    }
    if (typeof name !== "string") return null;
    const tag = name.trim();
    if (tag.length === 0) continue;
    const key = tag.toLowerCase();
    if (!keys.includes(key)) {
      keys.push(key);
      tags.push(tag);
    }
  }
  return tags;
}

function parseActionContact(raw: unknown): MauticActionContact | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as { id?: unknown; tags?: unknown; points?: unknown };
  const id = Number(record.id);
  if (!Number.isInteger(id) || Math.sign(id) !== 1) return null;
  const email = contactEmail(record as MauticContactPayload);
  if (email === null) return null;
  const tags = parseContactTags(record.tags);
  if (tags === null) return null;
  return { id, email, tags, points: parseActionPoints(record.points) };
}

function parseTagDefinitions(raw: unknown): string[] | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as { tags?: unknown };
  if (record.tags === undefined || record.tags === null) return [];
  return parseContactTags(record.tags);
}

async function readMauticContactById(
  id: number,
  config: MauticConfig,
  fetchImpl: typeof fetch,
  now: () => number,
): Promise<MauticReadResult> {
  const fetched = await authorizedMauticFetch(fetchImpl, config, now, `${config.baseUrl}/api/contacts/${id}`, {});
  if ("failure" in fetched) {
    return { ok: false, contact: null, status: fetched.failure.status, reason: "upstream" };
  }
  const response = fetched.response;
  if (response.status === 429 || Math.floor(response.status / 100) === 5) {
    return { ok: false, contact: null, status: response.status, reason: "upstream" };
  }
  if (!response.ok) return { ok: false, contact: null, status: response.status, reason: "upstream" };
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, contact: null, status: response.status, reason: "malformed" };
  }
  const rawContact =
    body && typeof body === "object" && !Array.isArray(body) && Object.prototype.hasOwnProperty.call(body, "contact")
      ? (body as { contact?: unknown }).contact
      : body;
  const contact = parseActionContact(rawContact);
  if (!contact) return { ok: false, contact: null, status: response.status, reason: "malformed" };
  return { ok: true, contact, status: response.status, reason: null };
}

async function lookupMauticContactByEmail(
  email: string,
  config: MauticConfig,
  fetchImpl: typeof fetch,
  now: () => number,
): Promise<MauticReadResult> {
  const url = `${config.baseUrl}/api/contacts?search=email:${encodeURIComponent(email)}&limit=2`;
  const searched = await authorizedMauticFetch(fetchImpl, config, now, url, {});
  if ("failure" in searched) {
    return { ok: false, contact: null, status: searched.failure.status, reason: "upstream" };
  }
  const response = searched.response;
  if (response.status === 429 || Math.floor(response.status / 100) === 5) {
    return { ok: false, contact: null, status: response.status, reason: "upstream" };
  }
  if (!response.ok) return { ok: false, contact: null, status: response.status, reason: "upstream" };
  const parsed = await parseContactSearch(response, email);
  if (parsed.kind === "none") return { ok: false, contact: null, status: response.status, reason: "not_found" };
  if (parsed.kind === "invalid") {
    return { ok: false, contact: null, status: response.status, reason: parsed.reason };
  }
  const read = await readMauticContactById(parsed.id, config, fetchImpl, now);
  if (!read.ok || !read.contact) return read;
  if (read.contact.email !== email) {
    return { ok: false, contact: null, status: read.status, reason: "mismatch" };
  }
  return read;
}

async function ensureMauticTagDefinitions(
  tags: string[],
  config: MauticConfig,
  fetchImpl: typeof fetch,
  now: () => number,
): Promise<EnsureTagsResult> {
  if (tags.length === 0) return { ok: true, uncertain: false, status: 200, reason: null };
  const listed = await authorizedMauticFetch(fetchImpl, config, now, `${config.baseUrl}/api/tags?limit=200`, {});
  if ("failure" in listed) {
    return {
      ok: false,
      uncertain: listed.failure.reason === undefined && listed.failure.retryable,
      status: listed.failure.status,
      reason: listed.failure.reason ?? "upstream",
    };
  }
  const response = listed.response;
  if (response.status === 429 || Math.floor(response.status / 100) === 5) {
    return { ok: false, uncertain: true, status: response.status, reason: "upstream" };
  }
  if (!response.ok) return { ok: false, uncertain: false, status: response.status, reason: "upstream" };
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, uncertain: true, status: response.status, reason: "malformed" };
  }
  const existing = parseTagDefinitions(body);
  if (existing === null) {
    return { ok: false, uncertain: true, status: response.status, reason: "malformed" };
  }
  const keys = existing.map(function (name: string) { return name.toLowerCase(); });
  for (const tag of tags) {
    const key = tag.toLowerCase();
    if (keys.includes(key)) continue;
    const created = await authorizedMauticFetch(fetchImpl, config, now, `${config.baseUrl}/api/tags/new`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tag }),
    });
    if ("failure" in created) {
      return {
        ok: false,
        uncertain: created.failure.reason === undefined && created.failure.retryable,
        status: created.failure.status,
        reason: created.failure.reason ?? "upstream",
      };
    }
    const createResponse = created.response;
    if (createResponse.status === 429 || Math.floor(createResponse.status / 100) === 5) {
      return { ok: false, uncertain: true, status: createResponse.status, reason: "upstream" };
    }
    if (!createResponse.ok && createResponse.status !== 409) {
      return { ok: false, uncertain: false, status: createResponse.status, reason: "upstream" };
    }
    keys.push(key);
  }
  return { ok: true, uncertain: false, status: 200, reason: null };
}

async function applyMauticTags(
  contact: MauticActionContact,
  requestedTags: string[],
  config: MauticConfig,
  fetchImpl: typeof fetch,
  now: () => number,
): Promise<TagApplyResult> {
  const existing = contact.tags.slice();
  const existingKeys = existing.map(function (tag: string) { return tag.toLowerCase(); });
  const added = requestedTags.filter(function (tag: string) { return !existingKeys.includes(tag.toLowerCase()); });
  if (added.length === 0) {
    return { ok: true, uncertain: false, status: "applied", added: [], latest: contact, observed: existing, reason: null };
  }
  const defined = await ensureMauticTagDefinitions(added, config, fetchImpl, now);
  if (!defined.ok) {
    return {
      ok: false,
      uncertain: defined.uncertain,
      status: defined.uncertain ? "uncertain" : "failed",
      added: [],
      latest: contact,
      observed: existing,
      reason: defined.reason,
    };
  }
  const union = existing.slice();
  for (const tag of added) union.push(tag);
  const written = await authorizedMauticFetch(
    fetchImpl,
    config,
    now,
    `${config.baseUrl}/api/contacts/${contact.id}/contact/add`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tags: union }),
    },
  );
  if ("failure" in written) {
    const uncertain = written.failure.reason === undefined && written.failure.retryable;
    return {
      ok: false,
      uncertain,
      status: uncertain ? "uncertain" : "failed",
      added: [],
      latest: contact,
      observed: existing,
      reason: written.failure.reason ?? "upstream",
    };
  }
  const response = written.response;
  if (response.status === 429 || Math.floor(response.status / 100) === 5) {
    return {
      ok: false,
      uncertain: Math.floor(response.status / 100) === 5,
      status: Math.floor(response.status / 100) === 5 ? "uncertain" : "failed",
      added: [],
      latest: contact,
      observed: existing,
      reason: "upstream",
    };
  }
  if (!response.ok) {
    return { ok: false, uncertain: false, status: "failed", added: [], latest: contact, observed: existing, reason: "upstream" };
  }
  const readback = await readMauticContactById(contact.id, config, fetchImpl, now);
  if (!readback.ok || !readback.contact) {
    return { ok: false, uncertain: true, status: "uncertain", added: [], latest: null, observed: existing, reason: readback.reason };
  }
  const observed = readback.contact.tags;
  const preserved = existing.every(function (tag: string) {
    return observed.some(function (current: string) { return current.toLowerCase() === tag.toLowerCase(); });
  });
  const present = requestedTags.every(function (tag: string) {
    return observed.some(function (current: string) { return current.toLowerCase() === tag.toLowerCase(); });
  });
  if (!preserved || !present) {
    return {
      ok: false,
      uncertain: true,
      status: "uncertain",
      added: [],
      latest: readback.contact,
      observed,
      reason: "readback_mismatch",
    };
  }
  return { ok: true, uncertain: false, status: "applied", added, latest: readback.contact, observed, reason: null };
}

async function readContactPointsAfterWrite(
  contactId: number,
  config: MauticConfig,
  fetchImpl: typeof fetch,
  now: () => number,
): Promise<number | null> {
  const readback = await readMauticContactById(contactId, config, fetchImpl, now);
  if (!readback.ok || !readback.contact) return null;
  return readback.contact.points;
}

async function applyMauticPoints(
  contact: MauticActionContact,
  requestedPoints: number,
  config: MauticConfig,
  fetchImpl: typeof fetch,
  now: () => number,
): Promise<PointsApplyResult> {
  if (contact.points === null) {
    return { status: "not_applied", before: null, observedAfter: null, reason: "points_readback_unavailable" };
  }
  const before = contact.points;
  const written = await authorizedMauticFetch(
    fetchImpl,
    config,
    now,
    `${config.baseUrl}/api/contacts/${contact.id}/points/plus/${requestedPoints}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        eventName: "Zar i Szlif product action",
        actionName: "contact_action",
        points: requestedPoints,
      }),
    },
  );
  if ("failure" in written) {
    const uncertain = written.failure.reason === undefined && written.failure.retryable;
    const observedAfter = uncertain ? await readContactPointsAfterWrite(contact.id, config, fetchImpl, now) : null;
    return {
      status: uncertain ? "uncertain" : "not_applied",
      before,
      observedAfter,
      reason: written.failure.reason ?? "upstream",
    };
  }
  const response = written.response;
  if (response.status === 429 || Math.floor(response.status / 100) === 4) {
    return { status: "not_applied", before, observedAfter: null, reason: "provider_rejected" };
  }
  if (Math.floor(response.status / 100) === 5) {
    const observedAfter = await readContactPointsAfterWrite(contact.id, config, fetchImpl, now);
    return { status: "uncertain", before, observedAfter, reason: "provider_uncertain" };
  }
  if (!response.ok) {
    return { status: "not_applied", before, observedAfter: null, reason: "provider_rejected" };
  }
  const observedAfter = await readContactPointsAfterWrite(contact.id, config, fetchImpl, now);
  if (observedAfter === null) {
    return { status: "uncertain", before, observedAfter: null, reason: "readback_unavailable" };
  }
  if (observedAfter !== before + requestedPoints) {
    return { status: "uncertain", before, observedAfter, reason: "readback_mismatch" };
  }
  return { status: "applied", before, observedAfter, reason: null };
}

export async function applyMauticContactAction(
  grant: VerifiedGrant | null | undefined,
  input: { tags?: unknown; points?: unknown },
  env: MauticEnv,
  deps: { fetchImpl?: typeof fetch; now?: () => number; log?: (...args: unknown[]) => void } = {},
): Promise<MauticContactActionResult> {
  const log = deps.log ?? console.log;
  let email: string;
  try {
    email = canonicalContactEmail(grant);
  } catch {
    return newActionResult("denied", "unauthorized", "A verified signed-in account is required for this Mautic contact action.");
  }
  if (!hasMauticContactWriteScope(grant)) {
    return newActionResult("denied", "insufficient_scope", "The Mautic contact action requires the kompas.mautic.write scope.");
  }
  const parsedTags = normalizeActionTags(input.tags);
  const parsedPoints = normalizeActionPoints(input.points);
  if (!parsedTags.ok || !parsedPoints.ok) {
    return newActionResult("failed", "invalid_request", "Invalid tags or points; no Mautic request was made.");
  }
  const requestedTags = parsedTags.tags;
  const requestedPoints = parsedPoints.points;
  if (requestedTags.length === 0 && requestedPoints === null) {
    return newActionResult("failed", "invalid_request", "At least one tag or a positive points value is required.");
  }
  if (!isMauticEnabled(env)) {
    return newActionResult("failed", "disabled", "Mautic integration is disabled; no request was made.");
  }
  const config = mauticConfig(env);
  if (!config) {
    return newActionResult("failed", "unconfigured", "Mautic integration is not configured; no request was made.");
  }
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const lookup = await lookupMauticContactByEmail(email, config, fetchImpl, now);
  if (!lookup.ok || !lookup.contact) {
    return newActionResult("failed", lookup.reason ?? "upstream", "The authorized Mautic contact could not be resolved; no write was made.");
  }
  const contact = lookup.contact;
  const result = newActionResult("applied", null, "No Mautic write requested.");
  result.contactId = contact.id;
  result.tags.requested = requestedTags;
  result.tags.existing = contact.tags.slice();
  result.tags.observed = contact.tags.slice();
  result.points.requested = requestedPoints;
  let latest = contact;
  if (requestedTags.length !== 0) {
    const tagResult = await applyMauticTags(contact, requestedTags, config, fetchImpl, now);
    result.tags.status = tagResult.status;
    result.tags.added = tagResult.added;
    result.tags.observed = tagResult.observed;
    if (tagResult.latest) latest = tagResult.latest;
    if (!tagResult.ok) {
      result.ok = false;
      result.outcome = tagResult.uncertain ? "uncertain" : "failed";
      result.reason = tagResult.reason;
      result.reconciliationRequired = tagResult.uncertain;
      result.message = tagResult.uncertain
        ? "The tag write has an uncertain outcome; reconcile in Mautic before retrying."
        : "The tag write failed; no points write was made.";
      if (requestedPoints !== null) result.points.status = "not_attempted";
      log(`mautic: contact action ${result.outcome} for ${maskEmail(email)}`);
      return result;
    }
  } else {
    result.tags.status = "not_requested";
  }
  if (requestedPoints !== null) {
    const pointsResult = await applyMauticPoints(latest, requestedPoints, config, fetchImpl, now);
    result.points.before = pointsResult.before;
    result.points.observedAfter = pointsResult.observedAfter;
    result.points.status = pointsResult.status;
    if (pointsResult.status !== "applied") {
      result.ok = false;
      result.reason = pointsResult.reason;
      if (pointsResult.status === "uncertain") {
        result.outcome = "uncertain";
        result.reconciliationRequired = true;
        result.message = "The points write has an uncertain outcome; reconcile in native Mautic point history before retrying.";
      } else {
        result.outcome = "failed";
        result.reconciliationRequired = false;
        result.message = "The points write was rejected or could not be verified; no automatic retry was made.";
      }
      log(`mautic: contact action ${result.outcome} for ${maskEmail(email)}`);
      return result;
    }
    result.message = "Tags and points were applied and read back from Mautic.";
  } else {
    result.points.status = "not_requested";
    result.message = "Tags were applied and read back from Mautic.";
  }
  log(`mautic: contact action applied for ${maskEmail(email)}`);
  return result;
}