// Optional per-user Google Calendar/Tasks integration.
//
// Consent is separate from Product sign-in: the browser starts it only through
// the integration API, with the least scopes that can create a dedicated
// "Żar i Szlif" calendar/list and insert entries. Google tokens are encrypted
// (AES-256-GCM) before they reach PostgREST, and every store call carries the
// caller's Supabase token so RLS enforces owner_id = auth.uid(). Raw tokens,
// authorization codes and client secrets are never logged or returned.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { GoogleIntegrationConfig } from "./config.ts";
import { InvalidArgumentError, PostgrestError, type SupabaseConfig } from "./supabase.ts";

export const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
export const GOOGLE_USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";
export const GOOGLE_CALENDAR_API = "https://www.googleapis.com/calendar/v3";
export const GOOGLE_TASKS_API = "https://tasks.googleapis.com/tasks/v1";
export const GOOGLE_CALENDAR_SUMMARY = "Żar i Szlif";
export const GOOGLE_TASK_LIST_TITLE = "Żar i Szlif";
export const DEFAULT_TIME_ZONE = "Europe/Warsaw";
export const GOOGLE_SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/calendar.app.created",
  "https://www.googleapis.com/auth/tasks",
] as const;
export const GOOGLE_REQUIRED_SCOPES = GOOGLE_SCOPES;
// Google's token response expands shorthand scopes to canonical userinfo URIs.
// Accept both forms so a valid consent response is not mistaken for a missing
// `email` scope.
const GOOGLE_SCOPE_ALIASES: Readonly<Record<string, string>> = {
  "https://www.googleapis.com/auth/userinfo.email": "email",
  "https://www.googleapis.com/auth/userinfo.profile": "profile",
};

export type GoogleWriteKind = "calendar_event" | "task";
export type GoogleIntegrationStatus = "connected" | "needs_reconnect";

export interface GoogleIntegrationRow {
  google_sub: string;
  google_email: string | null;
  token_ciphertext: string;
  token_expires_at: string;
  scopes: string;
  status: GoogleIntegrationStatus;
  time_zone: string;
  calendar_id: string | null;
  tasklist_id: string | null;
  connected_at: string;
  updated_at: string;
}

export interface GoogleWriteRow {
  kind: GoogleWriteKind;
  idempotency_key: string;
  request_hash: string;
  state: "pending" | "completed";
  provider_id: string | null;
  result: unknown;
  created_at: string;
  updated_at: string;
}

export interface GoogleTokenBundle {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  scope: string;
}

export interface GoogleIntegrationStatusDto {
  configured: boolean;
  connected: boolean;
  status: "unavailable" | "disconnected" | "connected" | "action_needed" | "needs_reconnect";
  googleEmail: string | null;
  timeZone: string | null;
  calendarReady: boolean;
  taskListReady: boolean;
}

export interface GoogleCalendarEvent {
  provider: "google_calendar";
  id: string;
  title: string;
  description: string | null;
  location: string | null;
  start: string | null;
  end: string | null;
  timeZone: string;
  htmlLink: string | null;
  status: string;
}

export interface GoogleTask {
  provider: "google_tasks";
  id: string;
  title: string;
  notes: string | null;
  due: string | null;
  status: string;
  selfLink: string | null;
  updated: string | null;
}

export class GoogleNotConnectedError extends Error {
  constructor(message = "Google integration is not connected") {
    super(message);
    this.name = "GoogleNotConnectedError";
  }
}

export class GoogleReconnectRequiredError extends Error {
  constructor(message = "Google integration requires reconnection") {
    super(message);
    this.name = "GoogleReconnectRequiredError";
  }
}

export class GoogleConsentError extends Error {
  constructor(message = "required Google consent was not granted") {
    super(message);
    this.name = "GoogleConsentError";
  }
}

export class GoogleOAuthError extends Error {
  constructor(message = "Google OAuth exchange failed") {
    super(message);
    this.name = "GoogleOAuthError";
  }
}

export class GooglePermissionError extends Error {
  constructor(message = "Google denied the requested operation") {
    super(message);
    this.name = "GooglePermissionError";
  }
}

export class GoogleWriteInProgressError extends Error {
  constructor(message = "a Google write with this idempotency key is still in progress") {
    super(message);
    this.name = "GoogleWriteInProgressError";
  }
}

export class GoogleIdempotencyConflictError extends Error {
  constructor(message = "idempotency key was already used for a different request") {
    super(message);
    this.name = "GoogleIdempotencyConflictError";
  }
}

export class GoogleUpstreamError extends Error {
  readonly status: number;
  readonly retryable: boolean;

  constructor(status: number, retryable: boolean, message = `Google request failed (${status})`) {
    super(message);
    this.name = "GoogleUpstreamError";
    this.status = status;
    this.retryable = retryable;
  }
}

// ---- validation -----------------------------------------------------------

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]+$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

export function normalizeTimeZone(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new InvalidArgumentError("timeZone must be an IANA time zone");
  }
  const value = raw.trim();
  if (value.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(value)) {
    throw new InvalidArgumentError("timeZone must be an IANA time zone");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(0);
  } catch {
    throw new InvalidArgumentError("timeZone must be an IANA time zone");
  }
  return value;
}

export function normalizeIdempotencyKey(raw: unknown): string {
  if (
    typeof raw !== "string" ||
    raw.length < 8 ||
    raw.length > 128 ||
    !IDEMPOTENCY_KEY.test(raw)
  ) {
    throw new InvalidArgumentError(
      "idempotencyKey must be 8-128 characters of letters, digits, dot, underscore, colon or dash",
    );
  }
  return raw;
}

export interface CalendarEventInput {
  title: string;
  description?: string | null;
  location?: string | null;
  start: string;
  end: string;
  timeZone?: string;
  idempotencyKey: string;
}

export interface NormalizedCalendarEventInput {
  title: string;
  description: string | null;
  location: string | null;
  start: string;
  end: string;
  timeZone: string | undefined;
  idempotencyKey: string;
}

export function normalizeCalendarEventInput(input: CalendarEventInput): NormalizedCalendarEventInput {
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (title.length < 1 || title.length > 200) {
    throw new InvalidArgumentError("title must be 1-200 characters");
  }
  const description = input.description ?? null;
  if (description !== null && (typeof description !== "string" || description.length > 4000)) {
    throw new InvalidArgumentError("description must be a string of at most 4000 characters");
  }
  const location = input.location ?? null;
  if (location !== null && (typeof location !== "string" || location.length > 300)) {
    throw new InvalidArgumentError("location must be a string of at most 300 characters");
  }
  if (typeof input.start !== "string" || !RFC3339.test(input.start) || Number.isNaN(Date.parse(input.start))) {
    throw new InvalidArgumentError("start must be an ISO 8601 date-time with an offset");
  }
  if (typeof input.end !== "string" || !RFC3339.test(input.end) || Number.isNaN(Date.parse(input.end))) {
    throw new InvalidArgumentError("end must be an ISO 8601 date-time with an offset");
  }
  if (Date.parse(input.start) >= Date.parse(input.end)) {
    throw new InvalidArgumentError("end must be after start");
  }
  const timeZone =
    input.timeZone === undefined || input.timeZone === null || input.timeZone === ""
      ? undefined
      : normalizeTimeZone(input.timeZone);
  return {
    title,
    description,
    location,
    start: input.start,
    end: input.end,
    timeZone,
    idempotencyKey: normalizeIdempotencyKey(input.idempotencyKey),
  };
}

export interface GoogleTaskInput {
  title: string;
  notes?: string | null;
  due?: string | null;
  idempotencyKey: string;
}

export interface NormalizedGoogleTaskInput {
  title: string;
  notes: string | null;
  due: string | null;
  idempotencyKey: string;
}

export function normalizeGoogleTaskInput(input: GoogleTaskInput): NormalizedGoogleTaskInput {
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (title.length < 1 || title.length > 200) {
    throw new InvalidArgumentError("title must be 1-200 characters");
  }
  const notes = input.notes ?? null;
  if (notes !== null && (typeof notes !== "string" || notes.length > 4000)) {
    throw new InvalidArgumentError("notes must be a string of at most 4000 characters");
  }
  let due: string | null = null;
  if (input.due !== undefined && input.due !== null) {
    if (
      typeof input.due !== "string" ||
      !RFC3339.test(input.due) ||
      Number.isNaN(Date.parse(input.due))
    ) {
      throw new InvalidArgumentError("due must be an ISO 8601 date-time with an offset");
    }
    due = new Date(input.due).toISOString();
  }
  return { title, notes, due, idempotencyKey: normalizeIdempotencyKey(input.idempotencyKey) };
}

// ---- encryption -----------------------------------------------------------

const ENVELOPE_VERSION = "v1";

function sealJson(key: Buffer, aad: string, value: unknown): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [ENVELOPE_VERSION, iv.toString("base64url"), ciphertext.toString("base64url"), tag.toString("base64url")].join(".");
}

function openJson<T>(key: Buffer, aad: string, envelope: string): T | null {
  try {
    const parts = envelope.split(".");
    if (parts.length !== 4 || parts[0] !== ENVELOPE_VERSION) return null;
    const iv = Buffer.from(parts[1]!, "base64url");
    const ciphertext = Buffer.from(parts[2]!, "base64url");
    const tag = Buffer.from(parts[3]!, "base64url");
    if (iv.length !== 12 || tag.length !== 16) return null;
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    return JSON.parse(plaintext) as T;
  } catch {
    return null;
  }
}

export function encryptTokenBundle(key: Buffer, ownerId: string, bundle: GoogleTokenBundle): string {
  return sealJson(key, `google-integration-token:${ownerId}`, bundle);
}

export function decryptTokenBundle(key: Buffer, ownerId: string, envelope: string): GoogleTokenBundle | null {
  const value = openJson<GoogleTokenBundle>(key, `google-integration-token:${ownerId}`, envelope);
  if (
    !value ||
    typeof value.accessToken !== "string" ||
    value.accessToken === "" ||
    (value.refreshToken !== null && typeof value.refreshToken !== "string") ||
    typeof value.expiresAt !== "number" ||
    !Number.isFinite(value.expiresAt) ||
    typeof value.scope !== "string"
  ) {
    return null;
  }
  return value;
}

interface OAuthStatePayload {
  uid: string;
  verifier: string;
  timeZone: string;
  exp: number;
  nonce: string;
}

function sealOAuthState(key: Buffer, payload: OAuthStatePayload): string {
  return sealJson(key, "google-integration-oauth-state", payload);
}

function openOAuthState(key: Buffer, envelope: string): OAuthStatePayload | null {
  const value = openJson<OAuthStatePayload>(key, "google-integration-oauth-state", envelope);
  if (
    !value ||
    typeof value.uid !== "string" ||
    typeof value.verifier !== "string" ||
    typeof value.timeZone !== "string" ||
    typeof value.exp !== "number" ||
    typeof value.nonce !== "string"
  ) {
    return null;
  }
  return value;
}

// ---- PostgREST repository -------------------------------------------------

const INTEGRATION_COLUMNS = [
  "google_sub",
  "google_email",
  "token_ciphertext",
  "token_expires_at",
  "scopes",
  "status",
  "time_zone",
  "calendar_id",
  "tasklist_id",
  "connected_at",
  "updated_at",
].join(",");
const WRITE_COLUMNS = [
  "kind",
  "idempotency_key",
  "request_hash",
  "state",
  "provider_id",
  "result",
  "created_at",
  "updated_at",
].join(",");

export interface GoogleIntegrationRepository {
  get(accessToken: string): Promise<GoogleIntegrationRow | null>;
  upsert(accessToken: string, input: {
    googleSub: string;
    googleEmail: string | null;
    tokenCiphertext: string;
    tokenExpiresAt: number;
    scopes: string;
    status: GoogleIntegrationStatus;
    timeZone: string;
    calendarId: string | null;
    tasklistId: string | null;
  }): Promise<GoogleIntegrationRow>;
  update(accessToken: string, patch: Record<string, unknown>): Promise<GoogleIntegrationRow>;
  delete(accessToken: string): Promise<void>;
  getWrite(accessToken: string, kind: GoogleWriteKind, key: string): Promise<GoogleWriteRow | null>;
  insertWrite(accessToken: string, input: {
    kind: GoogleWriteKind;
    idempotencyKey: string;
    requestHash: string;
  }): Promise<GoogleWriteRow | null>;
  completeWrite(accessToken: string, kind: GoogleWriteKind, key: string, providerId: string, result: unknown): Promise<GoogleWriteRow>;
  deleteWrite(accessToken: string, kind: GoogleWriteKind, key: string): Promise<void>;
}

export interface GoogleRepositoryDeps {
  config: SupabaseConfig;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function mapIntegrationRow(row: unknown): GoogleIntegrationRow {
  if (row === null || typeof row !== "object" || Array.isArray(row)) {
    throw new PostgrestError(0, "unexpected google integration row");
  }
  const record = row as Record<string, unknown>;
  const text = (key: string): string => {
    const value = record[key];
    if (typeof value !== "string") throw new PostgrestError(0, `unexpected ${key} in google integration row`);
    return value;
  };
  const nullableText = (key: string): string | null => {
    const value = record[key];
    if (value === null || value === undefined) return null;
    if (typeof value === "string") return value;
    throw new PostgrestError(0, `unexpected ${key} in google integration row`);
  };
  const status = text("status");
  return {
    google_sub: text("google_sub"),
    google_email: nullableText("google_email"),
    token_ciphertext: text("token_ciphertext"),
    token_expires_at: text("token_expires_at"),
    scopes: text("scopes"),
    status: status === "needs_reconnect" ? "needs_reconnect" : "connected",
    time_zone: text("time_zone"),
    calendar_id: nullableText("calendar_id"),
    tasklist_id: nullableText("tasklist_id"),
    connected_at: text("connected_at"),
    updated_at: text("updated_at"),
  };
}

function mapWriteRow(row: unknown): GoogleWriteRow {
  if (row === null || typeof row !== "object" || Array.isArray(row)) {
    throw new PostgrestError(0, "unexpected google write row");
  }
  const record = row as Record<string, unknown>;
  const text = (key: string): string => {
    const value = record[key];
    if (typeof value !== "string") throw new PostgrestError(0, `unexpected ${key} in google write row`);
    return value;
  };
  const kind = text("kind");
  const state = text("state");
  return {
    kind: kind === "task" ? "task" : "calendar_event",
    idempotency_key: text("idempotency_key"),
    request_hash: text("request_hash"),
    state: state === "completed" ? "completed" : "pending",
    provider_id: typeof record.provider_id === "string" ? record.provider_id : null,
    result: record.result ?? null,
    created_at: text("created_at"),
    updated_at: text("updated_at"),
  };
}

export function createGoogleIntegrationRepository(deps: GoogleRepositoryDeps): GoogleIntegrationRepository {
  const { config } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 10_000;
  const integrationsUrl = `${config.url}/rest/v1/google_integrations`;
  const writesUrl = `${config.url}/rest/v1/google_integration_writes`;

  async function request(
    url: string,
    accessToken: string,
    options: { method?: "GET" | "POST" | "PATCH" | "DELETE"; body?: unknown; prefer?: string } = {},
  ): Promise<{ status: number; payload: unknown }> {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: options.method ?? "GET",
        headers: {
          apikey: config.anonKey,
          authorization: `Bearer ${accessToken}`,
          accept: "application/json",
          ...(options.body === undefined ? {} : { "content-type": "application/json" }),
          ...(options.prefer === undefined ? {} : { prefer: options.prefer }),
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new PostgrestError(502, "google integration store is unreachable");
    }
    const body = await response.text();
    if (!response.ok) {
      let message = `google integration query failed (${response.status})`;
      try {
        const parsed = JSON.parse(body) as { message?: unknown };
        if (typeof parsed.message === "string" && parsed.message.trim() !== "") {
          message = `google integration query failed (${response.status}): ${parsed.message}`;
        }
      } catch {
        // Keep the generic status-only message for non-JSON errors.
      }
      throw new PostgrestError(response.status, message);
    }
    if (body === "") return { status: response.status, payload: null };
    try {
      return { status: response.status, payload: JSON.parse(body) };
    } catch {
      throw new PostgrestError(response.status, "google integration query returned non-JSON");
    }
  }

  function firstIntegration(payload: unknown): GoogleIntegrationRow {
    if (!Array.isArray(payload) || payload.length === 0) {
      throw new PostgrestError(0, "google integration write returned no row");
    }
    return mapIntegrationRow(payload[0]);
  }

  function firstWrite(payload: unknown): GoogleWriteRow {
    if (!Array.isArray(payload) || payload.length === 0) {
      throw new PostgrestError(0, "google write returned no row");
    }
    return mapWriteRow(payload[0]);
  }

  function writeFilter(kind: GoogleWriteKind, key: string): string {
    return `kind=eq.${encodeURIComponent(kind)}&idempotency_key=eq.${encodeURIComponent(key)}`;
  }

  return {
    async get(accessToken) {
      const { payload } = await request(
        `${integrationsUrl}?select=${encodeURIComponent(INTEGRATION_COLUMNS)}&limit=1`,
        accessToken,
      );
      if (!Array.isArray(payload)) throw new PostgrestError(0, "google integration read did not return an array");
      return payload[0] === undefined ? null : mapIntegrationRow(payload[0]);
    },

    async upsert(accessToken, input) {
      const { payload } = await request(
        `${integrationsUrl}?on_conflict=owner_id&select=${encodeURIComponent(INTEGRATION_COLUMNS)}`,
        accessToken,
        {
          method: "POST",
          prefer: "resolution=merge-duplicates,return=representation",
          body: {
            google_sub: input.googleSub,
            google_email: input.googleEmail,
            token_ciphertext: input.tokenCiphertext,
            token_expires_at: new Date(input.tokenExpiresAt).toISOString(),
            scopes: input.scopes,
            status: input.status,
            time_zone: input.timeZone,
            calendar_id: input.calendarId,
            tasklist_id: input.tasklistId,
          },
        },
      );
      return firstIntegration(payload);
    },

    async update(accessToken, patch) {
      const { payload } = await request(
        `${integrationsUrl}?select=${encodeURIComponent(INTEGRATION_COLUMNS)}`,
        accessToken,
        { method: "PATCH", prefer: "return=representation", body: patch },
      );
      return firstIntegration(payload);
    },

    async delete(accessToken) {
      await request(integrationsUrl, accessToken, { method: "DELETE", prefer: "return=minimal" });
    },

    async getWrite(accessToken, kind, key) {
      const { payload } = await request(
        `${writesUrl}?${writeFilter(kind, key)}&select=${encodeURIComponent(WRITE_COLUMNS)}&limit=1`,
        accessToken,
      );
      if (!Array.isArray(payload)) throw new PostgrestError(0, "google write read did not return an array");
      return payload[0] === undefined ? null : mapWriteRow(payload[0]);
    },

    async insertWrite(accessToken, input) {
      try {
        const { payload } = await request(
          `${writesUrl}?select=${encodeURIComponent(WRITE_COLUMNS)}`,
          accessToken,
          {
            method: "POST",
            prefer: "return=representation",
            body: {
              kind: input.kind,
              idempotency_key: input.idempotencyKey,
              request_hash: input.requestHash,
              state: "pending",
            },
          },
        );
        return firstWrite(payload);
      } catch (error) {
        if (error instanceof PostgrestError && error.status === 409) return null;
        throw error;
      }
    },

    async completeWrite(accessToken, kind, key, providerId, result) {
      const { payload } = await request(
        `${writesUrl}?${writeFilter(kind, key)}&select=${encodeURIComponent(WRITE_COLUMNS)}`,
        accessToken,
        {
          method: "PATCH",
          prefer: "return=representation",
          body: { state: "completed", provider_id: providerId, result },
        },
      );
      return firstWrite(payload);
    },

    async deleteWrite(accessToken, kind, key) {
      await request(`${writesUrl}?${writeFilter(kind, key)}`, accessToken, {
        method: "DELETE",
        prefer: "return=minimal",
      });
    },
  };
}

// ---- service --------------------------------------------------------------

export interface GoogleIntegrationServiceDeps {
  config: GoogleIntegrationConfig;
  supabase: SupabaseConfig;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  retryBaseMs?: number;
}

export interface GoogleIntegrationService {
  configured: true;
  status(accessToken: string): Promise<GoogleIntegrationStatusDto>;
  startConnect(ownerId: string, input: { timeZone?: string | undefined }): Promise<{
    authorizationUrl: string;
    expiresInSeconds: number;
  }>;
  completeConnect(accessToken: string, ownerId: string, input: {
    code: string;
    state: string;
  }): Promise<GoogleIntegrationStatusDto>;
  disconnect(accessToken: string, ownerId: string): Promise<{ connected: false }>;
  createCalendarEvent(accessToken: string, ownerId: string, input: CalendarEventInput): Promise<{
    event: GoogleCalendarEvent;
    replayed: boolean;
  }>;
  createTask(accessToken: string, ownerId: string, input: GoogleTaskInput): Promise<{
    task: GoogleTask;
    replayed: boolean;
  }>;
}

export const GOOGLE_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

function scopeSet(scope: string): Set<string> {
  return new Set(
    scope
      .split(/\s+/)
      .filter(Boolean)
      .map((value) => GOOGLE_SCOPE_ALIASES[value] ?? value),
  );
}

function requireScopes(scope: string): string {
  const granted = scopeSet(scope);
  for (const required of GOOGLE_REQUIRED_SCOPES) {
    if (!granted.has(required)) {
      throw new GoogleConsentError(`Google consent is missing required scope ${required}`);
    }
  }
  return [...granted].sort().join(" ");
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function mapGoogleEvent(body: Record<string, unknown>, fallbackTimeZone: string): GoogleCalendarEvent {
  const id = body.id;
  if (typeof id !== "string" || id === "") {
    throw new GoogleUpstreamError(502, false, "Google Calendar returned no event id");
  }
  const start = body.start && typeof body.start === "object" ? (body.start as Record<string, unknown>) : {};
  const end = body.end && typeof body.end === "object" ? (body.end as Record<string, unknown>) : {};
  const text = (value: unknown, fallback: string | null): string | null =>
    typeof value === "string" ? value : fallback;
  return {
    provider: "google_calendar",
    id,
    title: text(body.summary, "") ?? "",
    description: text(body.description, null),
    location: text(body.location, null),
    start: text(start.dateTime, text(start.date, null)),
    end: text(end.dateTime, text(end.date, null)),
    timeZone: text(start.timeZone, fallbackTimeZone) ?? fallbackTimeZone,
    htmlLink: text(body.htmlLink, null),
    status: text(body.status, "confirmed") ?? "confirmed",
  };
}

function mapGoogleTask(body: Record<string, unknown>): GoogleTask {
  const id = body.id;
  if (typeof id !== "string" || id === "") {
    throw new GoogleUpstreamError(502, false, "Google Tasks returned no task id");
  }
  const text = (value: unknown, fallback: string | null): string | null =>
    typeof value === "string" ? value : fallback;
  return {
    provider: "google_tasks",
    id,
    title: text(body.title, "") ?? "",
    notes: text(body.notes, null),
    due: text(body.due, null),
    status: text(body.status, "needsAction") ?? "needsAction",
    selfLink: text(body.selfLink, null),
    updated: text(body.updated, null),
  };
}

function requestHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

export function googleCalendarEventId(ownerId: string, idempotencyKey: string): string {
  // Google Calendar event ids use base32hex (a-v, 0-9): lowercase hex plus the
  // "app" prefix stays inside that alphabet, and the hash binds the id to both
  // the user and the retry key so a repeated insert is a duplicate, not a copy.
  return `app${createHash("sha256").update(`${ownerId}\u0000${idempotencyKey}`).digest("hex")}`;
}

interface Connection {
  accessToken: string;
  ownerId: string;
  row: GoogleIntegrationRow;
  bundle: GoogleTokenBundle;
}

interface GoogleHttpResult {
  status: number;
  body: Record<string, unknown> | null;
  retryAfterMs: number | null;
}

function retryAfterMs(headers: Headers): number | null {
  const raw = headers.get("retry-after");
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 5_000);
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.max(0, Math.min(at - Date.now(), 5_000));
  return null;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function apiFailure(result: GoogleHttpResult): Error {
  if (result.status === 401) return new GoogleReconnectRequiredError();
  if (result.status === 403) return new GooglePermissionError();
  return new GoogleUpstreamError(
    result.status,
    isRetryableStatus(result.status),
    `Google API returned ${result.status}`,
  );
}

export function createGoogleIntegrationService(deps: GoogleIntegrationServiceDeps): GoogleIntegrationService {
  const { config, supabase } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 10_000;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxAttempts = Math.max(1, deps.maxAttempts ?? 3);
  const retryBaseMs = Math.max(0, deps.retryBaseMs ?? 250);
  const repository = createGoogleIntegrationRepository({
    config: supabase,
    fetchImpl,
    timeoutMs,
  });

  function tokenAad(ownerId: string): string {
    return `google-integration-token:${ownerId}`;
  }

  async function updateRow(conn: Connection, patch: Record<string, unknown>): Promise<GoogleIntegrationRow> {
    const row = await repository.update(conn.accessToken, patch);
    conn.row = row;
    return row;
  }

  async function markNeedsReconnect(conn: Connection): Promise<void> {
    try {
      await updateRow(conn, { status: "needs_reconnect" });
    } catch {
      // Best effort: the caller still gets the reconnect-required outcome.
    }
  }

  async function refreshConnection(conn: Connection, force = false): Promise<void> {
    if (!force && conn.bundle.expiresAt > now() + 60_000) return;
    const refreshToken = conn.bundle.refreshToken;
    if (!refreshToken) {
      await markNeedsReconnect(conn);
      throw new GoogleReconnectRequiredError("Google refresh token is unavailable");
    }
    let response: Response;
    try {
      response = await fetchImpl(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          refresh_token: refreshToken,
          grant_type: "refresh_token",
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new GoogleUpstreamError(0, true, "Google token refresh failed");
    }
    const text = await response.text();
    const payload = parseJsonObject(text);
    if (!response.ok) {
      const code = typeof payload?.error === "string" ? payload.error : "";
      if (response.status === 400 && (code === "invalid_grant" || code === "unauthorized_client")) {
        await markNeedsReconnect(conn);
        throw new GoogleReconnectRequiredError();
      }
      if (response.status === 401) {
        await markNeedsReconnect(conn);
        throw new GoogleReconnectRequiredError();
      }
      throw new GoogleUpstreamError(response.status, isRetryableStatus(response.status));
    }
    const accessToken = payload?.access_token;
    const expiresIn = Number(payload?.expires_in);
    if (typeof accessToken !== "string" || accessToken === "" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
      throw new GoogleUpstreamError(502, false, "Google token refresh returned an invalid response");
    }
    const nextBundle: GoogleTokenBundle = {
      accessToken,
      refreshToken:
        typeof payload?.refresh_token === "string" && payload.refresh_token !== ""
          ? payload.refresh_token
          : refreshToken,
      expiresAt: now() + expiresIn * 1000,
      scope: typeof payload?.scope === "string" && payload.scope.trim() !== ""
        ? requireScopes(payload.scope)
        : conn.bundle.scope,
    };
    const ciphertext = encryptTokenBundle(config.tokenKey, conn.ownerId, nextBundle);
    await updateRow(conn, {
      token_ciphertext: ciphertext,
      token_expires_at: new Date(nextBundle.expiresAt).toISOString(),
      scopes: nextBundle.scope,
      status: "connected",
    });
    conn.bundle = nextBundle;
  }

  async function googleRequest(
    conn: Connection,
    url: string,
    options: { method?: string; body?: unknown } = {},
  ): Promise<GoogleHttpResult> {
    await refreshConnection(conn);
    let authRetried = false;
    for (;;) {
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: options.method ?? "GET",
          headers: {
            authorization: `Bearer ${conn.bundle.accessToken}`,
            accept: "application/json",
            ...(options.body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        throw new GoogleUpstreamError(0, true, "Google request failed");
      }
      const text = await response.text();
      const body = text === "" ? null : parseJsonObject(text);
      if (response.status === 401 && !authRetried) {
        authRetried = true;
        await refreshConnection(conn, true);
        continue;
      }
      if (response.status === 401) {
        await markNeedsReconnect(conn);
        throw new GoogleReconnectRequiredError();
      }
      return {
        status: response.status,
        body,
        retryAfterMs: retryAfterMs(response.headers),
      };
    }
  }

  async function withRetry(
    conn: Connection,
    url: string,
    options: { method?: string; body?: unknown } = {},
  ): Promise<GoogleHttpResult> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const result = await googleRequest(conn, url, options);
        if (isRetryableStatus(result.status) && attempt < maxAttempts) {
          const delay = result.retryAfterMs ?? retryBaseMs * 2 ** (attempt - 1);
          if (delay > 0) await sleep(delay);
          continue;
        }
        return result;
      } catch (error) {
        if (
          error instanceof GoogleUpstreamError &&
          error.retryable &&
          attempt < maxAttempts
        ) {
          const delay = retryBaseMs * 2 ** (attempt - 1);
          if (delay > 0) await sleep(delay);
          continue;
        }
        throw error;
      }
    }
  }

  async function connectionFromRow(accessToken: string, ownerId: string, row: GoogleIntegrationRow): Promise<Connection> {
    if (row.status !== "connected") throw new GoogleReconnectRequiredError();
    const bundle = decryptTokenBundle(config.tokenKey, ownerId, row.token_ciphertext);
    if (!bundle) {
      // Ciphertext is bound to the owner and key version; a mismatch is never
      // silently treated as a valid connection.
      throw new GoogleReconnectRequiredError("stored Google credentials could not be decrypted");
    }
    return { accessToken, ownerId, row, bundle };
  }

  async function requireConnection(accessToken: string, ownerId: string): Promise<Connection> {
    const row = await repository.get(accessToken);
    if (!row) throw new GoogleNotConnectedError();
    return connectionFromRow(accessToken, ownerId, row);
  }

  async function ensureCalendar(conn: Connection): Promise<void> {
    const stored = conn.row.calendar_id;
    if (stored) {
      const check = await withRetry(conn, `${GOOGLE_CALENDAR_API}/calendars/${encodeURIComponent(stored)}`);
      if (check.status === 200) return;
      if (check.status !== 404) throw apiFailure(check);
    }
    const created = await withRetry(conn, `${GOOGLE_CALENDAR_API}/calendars`, {
      method: "POST",
      body: {
        summary: GOOGLE_CALENDAR_SUMMARY,
        description: "Kalendarz utworzony przez Żar i Szlif dla zdarzeń aplikacji.",
        timeZone: conn.row.time_zone,
      },
    });
    if (created.status !== 200 && created.status !== 201) throw apiFailure(created);
    const id = created.body?.id;
    if (typeof id !== "string" || id === "") {
      throw new GoogleUpstreamError(502, false, "Google Calendar returned no calendar id");
    }
    await updateRow(conn, { calendar_id: id });
  }

  async function ensureTaskList(conn: Connection): Promise<void> {
    const stored = conn.row.tasklist_id;
    if (stored) {
      const check = await withRetry(conn, `${GOOGLE_TASKS_API}/users/@me/lists/${encodeURIComponent(stored)}`);
      if (check.status === 200) return;
      if (check.status !== 404) throw apiFailure(check);
    }
    const listed = await withRetry(conn, `${GOOGLE_TASKS_API}/users/@me/lists?maxResults=100`);
    if (listed.status !== 200) throw apiFailure(listed);
    const items = Array.isArray(listed.body?.items) ? listed.body.items : [];
    for (const item of items) {
      if (
        item &&
        typeof item === "object" &&
        (item as Record<string, unknown>).title === GOOGLE_TASK_LIST_TITLE &&
        typeof (item as Record<string, unknown>).id === "string"
      ) {
        await updateRow(conn, { tasklist_id: (item as Record<string, unknown>).id as string });
        return;
      }
    }
    const created = await withRetry(conn, `${GOOGLE_TASKS_API}/users/@me/lists`, {
      method: "POST",
      body: { title: GOOGLE_TASK_LIST_TITLE },
    });
    if (created.status !== 200 && created.status !== 201) throw apiFailure(created);
    const id = created.body?.id;
    if (typeof id !== "string" || id === "") {
      throw new GoogleUpstreamError(502, false, "Google Tasks returned no list id");
    }
    await updateRow(conn, { tasklist_id: id });
  }

  function mapStatus(row: GoogleIntegrationRow | null): GoogleIntegrationStatusDto {
    if (!row) {
      return {
        configured: true,
        connected: false,
        status: "disconnected",
        googleEmail: null,
        timeZone: null,
        calendarReady: false,
        taskListReady: false,
      };
    }
    const connected = row.status === "connected";
    const calendarReady = Boolean(row.calendar_id);
    const taskListReady = Boolean(row.tasklist_id);
    return {
      configured: true,
      connected,
      status: !connected ? "needs_reconnect" : calendarReady && taskListReady ? "connected" : "action_needed",
      googleEmail: row.google_email,
      timeZone: row.time_zone,
      calendarReady,
      taskListReady,
    };
  }

  async function exchangeAuthorizationCode(code: string, verifier: string): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await fetchImpl(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({
          code,
          client_id: config.clientId,
          client_secret: config.clientSecret,
          redirect_uri: config.redirectUri,
          grant_type: "authorization_code",
          code_verifier: verifier,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new GoogleUpstreamError(0, true, "Google token exchange failed");
    }
    const text = await response.text();
    const payload = parseJsonObject(text);
    if (!response.ok || !payload) {
      if (response.status === 400 || response.status === 401) throw new GoogleOAuthError();
      throw new GoogleUpstreamError(response.status, isRetryableStatus(response.status));
    }
    return payload;
  }

  async function fetchUserInfo(accessToken: string): Promise<{ sub: string; email: string | null }> {
    let response: Response;
    try {
      response = await fetchImpl(GOOGLE_USERINFO_URL, {
        method: "GET",
        headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new GoogleUpstreamError(0, true, "Google userinfo request failed");
    }
    const text = await response.text();
    const payload = parseJsonObject(text);
    if (!response.ok || !payload) throw new GoogleOAuthError("Google userinfo failed");
    const sub = payload.sub;
    if (typeof sub !== "string" || sub.trim() === "") {
      throw new GoogleOAuthError("Google userinfo returned no subject");
    }
    return {
      sub,
      email: typeof payload.email === "string" && payload.email.trim() !== "" ? payload.email.trim() : null,
    };
  }

  async function revokeToken(token: string): Promise<void> {
    let response: Response;
    try {
      response = await fetchImpl(GOOGLE_REVOKE_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({ token }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new GoogleUpstreamError(0, true, "Google token revocation failed");
    }
    if (response.status >= 500 || response.status === 429) {
      throw new GoogleUpstreamError(response.status, true, "Google token revocation failed");
    }
    // 200 = revoked; 400/401 = already invalid/expired, so local disconnect may proceed.
  }

  async function cachedWrite(
    accessToken: string,
    kind: GoogleWriteKind,
    key: string,
    hash: string,
  ): Promise<GoogleWriteRow | null> {
    const write = await repository.getWrite(accessToken, kind, key);
    if (!write) return null;
    if (write.state === "pending") throw new GoogleWriteInProgressError();
    if (write.request_hash !== hash) throw new GoogleIdempotencyConflictError();
    return write;
  }

  async function beginWrite(
    accessToken: string,
    kind: GoogleWriteKind,
    key: string,
    hash: string,
  ): Promise<boolean> {
    const existing = await cachedWrite(accessToken, kind, key, hash);
    if (existing) return true;
    const inserted = await repository.insertWrite(accessToken, {
      kind,
      idempotencyKey: key,
      requestHash: hash,
    });
    if (inserted) return false;
    const raced = await cachedWrite(accessToken, kind, key, hash);
    if (raced) return true;
    throw new GoogleWriteInProgressError();
  }

  async function cleanupPending(accessToken: string, kind: GoogleWriteKind, key: string): Promise<void> {
    try {
      await repository.deleteWrite(accessToken, kind, key);
    } catch {
      // The original provider error is more useful than a cleanup failure.
    }
  }

  async function createConnected(accessToken: string, ownerId: string): Promise<Connection> {
    let conn = await requireConnection(accessToken, ownerId);
    // A proactive refresh keeps a nearly-expired access token from failing the
    // provisioning call below; googleRequest also refreshes reactively.
    if (conn.bundle.expiresAt <= now() + 60_000) await refreshConnection(conn);
    return conn;
  }

  return {
    configured: true,

    async status(accessToken) {
      return mapStatus(await repository.get(accessToken));
    },

    async startConnect(ownerId, input) {
      const timeZone =
        input.timeZone === undefined || input.timeZone === null || input.timeZone === ""
          ? DEFAULT_TIME_ZONE
          : normalizeTimeZone(input.timeZone);
      const verifier = randomBytes(32).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const expiresInSeconds = Math.floor(GOOGLE_OAUTH_STATE_TTL_MS / 1000);
      const state = sealOAuthState(config.tokenKey, {
        uid: ownerId,
        verifier,
        timeZone,
        exp: now() + GOOGLE_OAUTH_STATE_TTL_MS,
        nonce: randomBytes(16).toString("base64url"),
      });
      const url = new URL(GOOGLE_AUTHORIZE_URL);
      url.searchParams.set("client_id", config.clientId);
      url.searchParams.set("redirect_uri", config.redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("scope", GOOGLE_SCOPES.join(" "));
      url.searchParams.set("state", state);
      url.searchParams.set("code_challenge", challenge);
      url.searchParams.set("code_challenge_method", "S256");
      url.searchParams.set("access_type", "offline");
      url.searchParams.set("include_granted_scopes", "false");
      // prompt=consent makes Google issue a refresh token on reconnects too.
      url.searchParams.set("prompt", "consent");
      return { authorizationUrl: url.href, expiresInSeconds };
    },

    async completeConnect(accessToken, ownerId, input) {
      if (
        typeof input.code !== "string" ||
        input.code.length < 8 ||
        input.code.length > 2048 ||
        typeof input.state !== "string" ||
        input.state.length > 16384
      ) {
        throw new InvalidArgumentError("code and state are required");
      }
      const state = openOAuthState(config.tokenKey, input.state);
      if (!state || state.uid !== ownerId || state.exp <= now()) {
        throw new InvalidArgumentError("invalid or expired Google OAuth state");
      }
      const timeZone = normalizeTimeZone(state.timeZone);
      const existing = await repository.get(accessToken);
      const oldBundle = existing
        ? decryptTokenBundle(config.tokenKey, ownerId, existing.token_ciphertext)
        : null;
      const tokenPayload = await exchangeAuthorizationCode(input.code, state.verifier);
      const accessTokenValue = tokenPayload.access_token;
      const expiresIn = Number(tokenPayload.expires_in);
      if (
        typeof accessTokenValue !== "string" ||
        accessTokenValue === "" ||
        !Number.isFinite(expiresIn) ||
        expiresIn <= 0
      ) {
        throw new GoogleOAuthError("Google token exchange returned no access token");
      }
      const grantedScope = requireScopes(
        typeof tokenPayload.scope === "string" ? tokenPayload.scope : "",
      );
      const userInfo = await fetchUserInfo(accessTokenValue);
      const sameAccount = existing !== null && existing.google_sub === userInfo.sub;
      const refreshToken =
        typeof tokenPayload.refresh_token === "string" && tokenPayload.refresh_token !== ""
          ? tokenPayload.refresh_token
          : sameAccount
            ? oldBundle?.refreshToken ?? null
            : null;
      if (!refreshToken) {
        throw new GoogleConsentError("Google did not return offline access; please retry the connection");
      }
      if (existing && !sameAccount && oldBundle) {
        const oldToken = oldBundle.refreshToken ?? oldBundle.accessToken;
        try {
          await revokeToken(oldToken);
        } catch {
          // The new connection still replaces the old local ciphertext.
        }
      }
      const bundle: GoogleTokenBundle = {
        accessToken: accessTokenValue,
        refreshToken,
        expiresAt: now() + expiresIn * 1000,
        scope: grantedScope,
      };
      const ciphertext = encryptTokenBundle(config.tokenKey, ownerId, bundle);
      let row = await repository.upsert(accessToken, {
        googleSub: userInfo.sub,
        googleEmail: userInfo.email,
        tokenCiphertext: ciphertext,
        tokenExpiresAt: bundle.expiresAt,
        scopes: grantedScope,
        status: "connected",
        timeZone,
        calendarId: sameAccount ? existing?.calendar_id ?? null : null,
        tasklistId: sameAccount ? existing?.tasklist_id ?? null : null,
      });
      const conn: Connection = { accessToken, ownerId, row, bundle };
      try {
        await ensureCalendar(conn);
        await ensureTaskList(conn);
      } catch (error) {
        if (error instanceof GooglePermissionError || error instanceof GoogleConsentError) {
          try {
            row = await updateRow(conn, { status: "needs_reconnect" });
          } catch {
            // Keep the original provisioning error.
          }
        }
        throw error;
      }
      return mapStatus(conn.row);
    },

    async disconnect(accessToken, ownerId) {
      const row = await repository.get(accessToken);
      if (!row) return { connected: false };
      const bundle = decryptTokenBundle(config.tokenKey, ownerId, row.token_ciphertext);
      if (bundle) {
        await revokeToken(bundle.refreshToken ?? bundle.accessToken);
      }
      await repository.delete(accessToken);
      return { connected: false };
    },

    async createCalendarEvent(accessToken, ownerId, input) {
      const normalized = normalizeCalendarEventInput(input);
      const conn = await createConnected(accessToken, ownerId);
      const timeZone = normalized.timeZone ?? normalizeTimeZone(conn.row.time_zone);
      const request = {
        id: googleCalendarEventId(ownerId, normalized.idempotencyKey),
        summary: normalized.title,
        description: normalized.description,
        location: normalized.location,
        start: { dateTime: normalized.start, timeZone },
        end: { dateTime: normalized.end, timeZone },
      };
      const hash = requestHash({
        title: normalized.title,
        description: normalized.description,
        location: normalized.location,
        start: normalized.start,
        end: normalized.end,
        timeZone,
      });
      const key = normalized.idempotencyKey;
      const cached = await cachedWrite(accessToken, "calendar_event", key, hash);
      if (cached?.result) {
        return { event: cached.result as GoogleCalendarEvent, replayed: true };
      }
      await ensureCalendar(conn);
      try {
        if (await beginWrite(accessToken, "calendar_event", key, hash)) {
          const replayed = await cachedWrite(accessToken, "calendar_event", key, hash);
          return { event: replayed!.result as GoogleCalendarEvent, replayed: true };
        }
        const result = await withRetry(
          conn,
          `${GOOGLE_CALENDAR_API}/calendars/${encodeURIComponent(conn.row.calendar_id ?? "")}/events?sendUpdates=none`,
          { method: "POST", body: request },
        );
        let event: GoogleCalendarEvent;
        if (result.status === 200 || result.status === 201) {
          event = mapGoogleEvent(result.body ?? {}, timeZone);
        } else if (result.status === 409) {
          const existing = await withRetry(
            conn,
            `${GOOGLE_CALENDAR_API}/calendars/${encodeURIComponent(conn.row.calendar_id ?? "")}/events/${encodeURIComponent(request.id)}`,
          );
          if (existing.status !== 200) throw apiFailure(existing);
          event = mapGoogleEvent(existing.body ?? {}, timeZone);
        } else {
          throw apiFailure(result);
        }
        await repository.completeWrite(accessToken, "calendar_event", key, event.id, event);
        return { event, replayed: false };
      } catch (error) {
        await cleanupPending(accessToken, "calendar_event", key);
        throw error;
      }
    },

    async createTask(accessToken, ownerId, input) {
      const normalized = normalizeGoogleTaskInput(input);
      const conn = await createConnected(accessToken, ownerId);
      const hash = requestHash({
        title: normalized.title,
        notes: normalized.notes,
        due: normalized.due,
      });
      const key = normalized.idempotencyKey;
      const cached = await cachedWrite(accessToken, "task", key, hash);
      if (cached?.result) {
        return { task: cached.result as GoogleTask, replayed: true };
      }
      await ensureTaskList(conn);
      const request: Record<string, unknown> = { title: normalized.title };
      if (normalized.notes !== null) request.notes = normalized.notes;
      if (normalized.due !== null) request.due = normalized.due;
      try {
        if (await beginWrite(accessToken, "task", key, hash)) {
          const replayed = await cachedWrite(accessToken, "task", key, hash);
          return { task: replayed!.result as GoogleTask, replayed: true };
        }
        // shortcut: Google Tasks has no client-supplied id, so a retry after an
        // ambiguous provider 5xx can create a duplicate; the local mapping
        // guarantees idempotence once the first response is known.
        const result = await withRetry(
          conn,
          `${GOOGLE_TASKS_API}/lists/${encodeURIComponent(conn.row.tasklist_id ?? "")}/tasks`,
          { method: "POST", body: request },
        );
        if (result.status !== 200 && result.status !== 201) throw apiFailure(result);
        const task = mapGoogleTask(result.body ?? {});
        await repository.completeWrite(accessToken, "task", key, task.id, task);
        return { task, replayed: false };
      } catch (error) {
        await cleanupPending(accessToken, "task", key);
        throw error;
      }
    },
  };
}
