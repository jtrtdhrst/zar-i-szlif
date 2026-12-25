// mautic.ts
// Server-side Mautic contact upsert for verified Product registrations.
//
// This revives the inert Mautic client that lived in this worker before the
// repository reduction (see git history, KOMAA-786) and adds the durable
// retry the current task requires: a failed upsert is kept in the worker's KV
// under a deterministic per-e-mail key and retried with exponential backoff by
// the scheduled handler. Contact creation is NOT marketing consent: the
// integration assigns only the product-registered tag; it never infers
// marketing consent, sends e-mail or touches unsubscribe/suppression state.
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
  reason?: "malformed" | "ambiguous" | "mismatch" | "create_unverified" | "token" | "tag_missing" | "tag_ambiguous" | "tag_unverified";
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
  reason?: MauticUpsertResult["reason"];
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
 * Authorized API calls: attaches the bearer token and, when Mautic rejects it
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

const REGISTRATION_TAG = "product-registered";

type TagSearch = { kind: "found" } | { kind: "missing" } | { kind: "ambiguous" | "malformed" };

async function parseRegistrationTagSearch(response: Response): Promise<TagSearch> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { kind: "malformed" };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return { kind: "malformed" };
  const raw = body as { total?: unknown; tags?: unknown };
  const total = typeof raw.total === "number"
    ? raw.total
    : typeof raw.total === "string" && /^\d+$/.test(raw.total.trim())
      ? Number(raw.total.trim())
      : NaN;
  if (!Number.isInteger(total) || total < 0 || !raw.tags || typeof raw.tags !== "object") {
    return { kind: "malformed" };
  }
  const tags = Array.isArray(raw.tags) ? raw.tags : Object.values(raw.tags);
  if (tags.length > total) return { kind: "malformed" };
  if (tags.some((tag) => !tag || typeof tag !== "object" || typeof (tag as { tag?: unknown }).tag !== "string")) {
    return { kind: "malformed" };
  }
  const exact = tags.filter((tag) => (tag as { tag: string }).tag === REGISTRATION_TAG);
  if (exact.length > 1) return { kind: "ambiguous" };
  if (total > tags.length) return { kind: "malformed" };
  if (exact.length === 1) return { kind: "found" };
  return { kind: "missing" };
}

async function ensureRegistrationTag(
  config: MauticConfig,
  fetchImpl: typeof fetch,
  now: () => number,
): Promise<MauticFailure | null> {
  const result = await authorizedMauticFetch(
    fetchImpl,
    config,
    now,
    `${config.baseUrl}/api/tags?search=${encodeURIComponent(REGISTRATION_TAG)}&limit=100`,
  );
  if ("failure" in result) return result.failure;
  if (result.response.status === 429 || result.response.status >= 500) {
    return { retryable: true, status: result.response.status };
  }
  if (!result.response.ok) return { retryable: false, status: result.response.status };
  const parsed = await parseRegistrationTagSearch(result.response);
  if (parsed.kind === "found") return null;
  return {
    retryable: parsed.kind === "malformed",
    status: result.response.status,
    reason: parsed.kind === "missing" ? "tag_missing" : parsed.kind === "ambiguous" ? "tag_ambiguous" : "malformed",
  };
}

async function parseTaggedContact(response: Response, expectedEmail: string, expectedId: number): Promise<boolean> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return false;
  }
  const contact = (body as { contact?: MauticContactPayload & { tags?: unknown } } | null)?.contact;
  if (!contact || Number(contact.id) !== expectedId || contactEmail(contact) !== expectedEmail) return false;
  if (!Array.isArray(contact.tags)) return false;
  return contact.tags.some((tag) => tag && typeof tag === "object" && (tag as { tag?: unknown }).tag === REGISTRATION_TAG);
}

async function addRegistrationTag(
  id: number,
  email: string,
  config: MauticConfig,
  fetchImpl: typeof fetch,
  now: () => number,
): Promise<MauticFailure | null> {
  const result = await authorizedMauticFetch(fetchImpl, config, now, `${config.baseUrl}/api/contacts/${id}/edit`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tags: [REGISTRATION_TAG] }),
  });
  if ("failure" in result) return result.failure;
  if (result.response.status === 429 || result.response.status >= 500) {
    return { retryable: true, status: result.response.status };
  }
  if (!result.response.ok) return { retryable: false, status: result.response.status };
  if (!(await parseTaggedContact(result.response, email, id))) {
    return { retryable: true, status: result.response.status, reason: "tag_unverified" };
  }
  return null;
}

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

  const tagFailure = await ensureRegistrationTag(config, fetchImpl, now);
  if (tagFailure) return { ok: false, ...tagFailure };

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
    const tagged = await addRegistrationTag(parsed.id, normalized, config, fetchImpl, now);
    return tagged
      ? { ok: false, ...tagged }
      : { ok: true, retryable: false, status: searchResponse.status, action: "existing" };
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
  const tagged = await addRegistrationTag(createdId, normalized, config, fetchImpl, now);
  if (tagged) return { ok: false, ...tagged };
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
    deps.log(`mautic: permanent failure ${result.status}${result.reason ? ` (${result.reason})` : ""} for ${maskEmail(entry.email)}, dropping`);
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
