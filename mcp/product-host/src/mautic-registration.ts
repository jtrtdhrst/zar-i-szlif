// Narrowly authenticated Product Host endpoint for Google/Supabase registration
// -> Mautic contact/tag synchronization.

import type { Logger } from "./logger.ts";

export const REGISTRATION_TAG = "product-registered";

export interface MauticRegistrationConfig {
  enabled: boolean;
  webhookSecret: string;
  mcpUrl: string;
  mcpToken: string;
  supabaseUrl?: string;
  supabaseAnonKey?: string;
  drainIntervalMs?: number;
  drainBatchSize?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  maxAttempts?: number;
}

export interface MauticRegistrationService {
  handleWebhook(input: {
    method: string;
    secretHeader: string | null;
    rawBody: string;
  }): Promise<{ status: number; body: Record<string, unknown>; headers?: Record<string, string> }>;
  drainOnce(): Promise<{ claimed: number; succeeded: number; failed: number; dead: number }>;
  handleDrain(input: { secretHeader: string | null }): Promise<{
    status: number;
    body: Record<string, unknown>;
  }>;
}

interface SupabaseUserRecord {
  email?: unknown;
  email_confirmed_at?: unknown;
  confirmed_at?: unknown;
}

interface McpToolResult {
  content?: Array<{ type?: string; text?: string }>;
  isError?: boolean;
}

class McpHttpError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  constructor(status: number, message: string) {
    super(message);
    this.name = "McpHttpError";
    this.status = status;
    this.retryable = status === 429 || status >= 500 || status === 0;
  }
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

export function normalizeEmail(email: unknown): string | null {
  if (typeof email !== "string") return null;
  const clean = email.trim().toLowerCase();
  if (clean.length === 0 || clean.length > 254 || /\s/.test(clean)) return null;
  const [local, domain] = clean.split("@");
  if (!local || !domain || !domain.includes(".")) return null;
  return clean;
}

function confirmationTime(record: SupabaseUserRecord | null | undefined): string | null {
  const value = record?.email_confirmed_at ?? record?.confirmed_at;
  return typeof value === "string" && value !== "" ? value : null;
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function toolText(result: McpToolResult): string {
  return (result.content ?? [])
    .map((entry) => (typeof entry.text === "string" ? entry.text : ""))
    .join("\n");
}

function readContactTags(contact: Record<string, unknown>): string[] {
  const raw = contact.tags;
  if (Array.isArray(raw)) {
    return raw
      .map((entry) => {
        if (typeof entry === "string") return entry;
        if (entry && typeof entry === "object") {
          const tag = (entry as { tag?: unknown }).tag;
          return typeof tag === "string" ? tag : null;
        }
        return null;
      })
      .filter((entry): entry is string => entry !== null);
  }
  return [];
}

function contactEmail(contact: Record<string, unknown>): string | null {
  const raw = contact.email;
  return typeof raw === "string" ? normalizeEmail(raw) : null;
}

function readContactId(contact: Record<string, unknown>): number | null {
  const id = Number(contact.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function callMcpTool(
  config: MauticRegistrationConfig,
  fetchImpl: typeof fetch,
  name: string,
  args: Record<string, unknown>,
): Promise<McpToolResult> {
  const timeoutMs = config.timeoutMs ?? 5_000;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${config.mcpToken}`,
  };
  const initializeBody = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "zar-i-szlif-product-host", version: "0.2.0" },
    },
  };
  const initResponse = await fetchWithTimeout(fetchImpl, config.mcpUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(initializeBody),
  }, timeoutMs);
  if (!initResponse) throw new McpHttpError(0, "mcp initialize network failure");
  if (!initResponse.ok) throw new McpHttpError(initResponse.status, "mcp initialize failed");

  const callBody = {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name, arguments: args },
  };
  const response = await fetchWithTimeout(fetchImpl, config.mcpUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(callBody),
  }, timeoutMs);
  if (!response) throw new McpHttpError(0, "mcp tool network failure");
  if (!response.ok) throw new McpHttpError(response.status, "mcp tool http failure");

  let json: Record<string, unknown>;
  try {
    json = (await response.json()) as Record<string, unknown>;
  } catch {
    throw new McpHttpError(response.status, "mcp tool response was not JSON");
  }
  if (json.error && typeof json.error === "object") {
    const message = (json.error as { message?: unknown }).message;
    throw new McpHttpError(400, typeof message === "string" ? message : "mcp tool error");
  }
  const result = json.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new McpHttpError(response.status, "mcp tool returned no result");
  }
  const typed = result as McpToolResult;
  if (typed.isError) {
    throw new McpHttpError(400, toolText(typed) || "mcp tool failed");
  }
  return typed;
}

export function createMauticRegistrationService(config: MauticRegistrationConfig): MauticRegistrationService {
  const fetchImpl = config.fetchImpl ?? fetch;
  const maxAttempts = Math.max(1, config.maxAttempts ?? 3);

  async function verifyRegistrationTag(): Promise<{ ok: true } | { ok: false; retryable: boolean; reason: string }> {
    let result: McpToolResult;
    try {
      result = await callMcpTool(config, fetchImpl, "list_tags", {
        search: REGISTRATION_TAG,
        limit: 200,
      });
    } catch (error) {
      const httpError = error instanceof McpHttpError ? error : null;
      return {
        ok: false,
        retryable: httpError?.retryable ?? true,
        reason: "tag_lookup_failed",
      };
    }
    const parsed = extractJsonObject(toolText(result));
    if (!parsed) return { ok: false, retryable: true, reason: "malformed" };
    const total =
      typeof parsed.total === "number"
        ? parsed.total
        : typeof parsed.total === "string" && /^\d+$/.test(parsed.total.trim())
          ? Number(parsed.total.trim())
          : NaN;
    const tagsRaw = parsed.tags;
    const tags = Array.isArray(tagsRaw)
      ? tagsRaw
      : tagsRaw && typeof tagsRaw === "object"
        ? Object.values(tagsRaw)
        : null;
    if (!Number.isInteger(total) || total < 0 || !Array.isArray(tags) || tags.length > total || total > tags.length) {
      return { ok: false, retryable: true, reason: "malformed" };
    }
    if (tags.some((tag) => !tag || typeof tag !== "object" || typeof (tag as { tag?: unknown }).tag !== "string")) {
      return { ok: false, retryable: true, reason: "malformed" };
    }
    const exact = tags.filter((tag) => (tag as { tag: string }).tag === REGISTRATION_TAG);
    if (exact.length > 1) return { ok: false, retryable: false, reason: "tag_ambiguous" };
    if (exact.length === 0) return { ok: false, retryable: false, reason: "tag_missing" };
    return { ok: true };
  }

  async function getContactByEmail(email: string): Promise<
    | { kind: "none" }
    | { kind: "one"; id: number; tags: string[] }
    | { kind: "invalid"; retryable: boolean; reason: string }
  > {
    let result: McpToolResult;
    try {
      result = await callMcpTool(config, fetchImpl, "get_contact", { email });
    } catch (error) {
      const httpError = error instanceof McpHttpError ? error : null;
      return { kind: "invalid", retryable: httpError?.retryable ?? true, reason: "contact_lookup_failed" };
    }
    const text = toolText(result);
    if (/no contact found/i.test(text)) return { kind: "none" };
    const parsed = extractJsonObject(text);
    if (!parsed) return { kind: "invalid", retryable: true, reason: "malformed" };
    const contact = (parsed.contact && typeof parsed.contact === "object" && !Array.isArray(parsed.contact)
      ? parsed.contact
      : parsed) as Record<string, unknown>;
    const id = readContactId(contact);
    const emailValue = contactEmail(contact);
    if (id === null || emailValue !== email) {
      return { kind: "invalid", retryable: true, reason: "mismatch" };
    }
    return { kind: "one", id, tags: readContactTags(contact) };
  }

  async function createContact(email: string): Promise<
    | { ok: true; id: number; tags: string[] }
    | { ok: false; retryable: boolean; reason: string }
  > {
    let result: McpToolResult;
    try {
      result = await callMcpTool(config, fetchImpl, "create_contact", {
        email,
        tags: [REGISTRATION_TAG],
      });
    } catch (error) {
      const httpError = error instanceof McpHttpError ? error : null;
      return {
        ok: false,
        retryable: httpError?.retryable ?? true,
        reason: "create_failed",
      };
    }
    const parsed = extractJsonObject(toolText(result));
    const contact = parsed && parsed.contact && typeof parsed.contact === "object" && !Array.isArray(parsed.contact)
      ? (parsed.contact as Record<string, unknown>)
      : parsed;
    if (!contact) return { ok: false, retryable: true, reason: "create_unverified" };
    const id = readContactId(contact);
    const emailValue = contactEmail(contact);
    if (id === null || emailValue !== email) {
      return { ok: false, retryable: true, reason: "create_unverified" };
    }
    const tags = readContactTags(contact);
    if (!tags.includes(REGISTRATION_TAG)) {
      const readBack = await getContactByEmail(email);
      if (readBack.kind !== "one" || !readBack.tags.includes(REGISTRATION_TAG)) {
        return { ok: false, retryable: true, reason: "tag_unverified" };
      }
      return { ok: true, id: readBack.id, tags: readBack.tags };
    }
    return { ok: true, id, tags };
  }

  async function addRegistrationTag(contactId: number): Promise<{ ok: true } | { ok: false; retryable: boolean; reason: string }> {
    try {
      await callMcpTool(config, fetchImpl, "add_contact_tags", {
        contactId,
        tags: [REGISTRATION_TAG],
      });
    } catch (error) {
      const httpError = error instanceof McpHttpError ? error : null;
      return {
        ok: false,
        retryable: httpError?.retryable ?? true,
        reason: "tag_update_failed",
      };
    }
    return { ok: true };
  }

  async function performRegistration(email: string): Promise<
    | { ok: true; action: "existing" | "created" }
    | { ok: false; retryable: boolean; reason: string }
  > {
    const tagStatus = await verifyRegistrationTag();
    if (!tagStatus.ok) return tagStatus;

    const existing = await getContactByEmail(email);
    if (existing.kind === "invalid") {
      return { ok: false, retryable: existing.retryable, reason: existing.reason };
    }
    if (existing.kind === "one") {
      const tagged = await addRegistrationTag(existing.id);
      if (!tagged.ok) return tagged;
      const readBack = await getContactByEmail(email);
      if (readBack.kind !== "one" || !readBack.tags.includes(REGISTRATION_TAG)) {
        return { ok: false, retryable: true, reason: "tag_unverified" };
      }
      return { ok: true, action: "existing" };
    }

    const created = await createContact(email);
    if (!created.ok) return created;
    if (!created.tags.includes(REGISTRATION_TAG)) {
      const tagged = await addRegistrationTag(created.id);
      if (!tagged.ok) return tagged;
    }
    const readBack = await getContactByEmail(email);
    if (readBack.kind !== "one" || !readBack.tags.includes(REGISTRATION_TAG)) {
      return { ok: false, retryable: true, reason: "tag_unverified" };
    }
    return { ok: true, action: "created" };
  }

  async function handleWebhook(input: {
    method: string;
    secretHeader: string | null;
    rawBody: string;
  }): Promise<{ status: number; body: Record<string, unknown>; headers?: Record<string, string> }> {
    if (input.method !== "POST") {
      return { status: 405, body: { ok: false }, headers: { allow: "POST" } };
    }
    if (!config.webhookSecret) {
      return { status: 503, body: { ok: false, error: "registration_not_configured" } };
    }
    if (!constantTimeEqual(input.secretHeader ?? "", config.webhookSecret)) {
      return { status: 401, body: { ok: false } };
    }

    if (input.rawBody.length > 64 * 1024) {
      return { status: 413, body: { ok: false } };
    }
    let payload: {
      type?: unknown;
      schema?: unknown;
      table?: unknown;
      record?: SupabaseUserRecord;
      old_record?: SupabaseUserRecord;
    };
    try {
      payload = JSON.parse(input.rawBody) as typeof payload;
    } catch {
      return { status: 400, body: { ok: false } };
    }
    const type = payload?.type;
    if (
      payload?.schema !== "auth" ||
      payload?.table !== "users" ||
      (type !== "INSERT" && type !== "UPDATE")
    ) {
      return { status: 400, body: { ok: false } };
    }
    const email = normalizeEmail(payload.record?.email);
    if (!email) return { status: 400, body: { ok: false } };
    if (!confirmationTime(payload.record)) {
      return { status: 202, body: { ok: true, queued: false, reason: "unconfirmed" } };
    }
    if (type === "UPDATE") {
      if (!payload.old_record || typeof payload.old_record !== "object") {
        return { status: 400, body: { ok: false } };
      }
      if (confirmationTime(payload.old_record)) {
        return { status: 202, body: { ok: true, queued: false, reason: "already_confirmed" } };
      }
    }

    if (!config.enabled) {
      return { status: 202, body: { ok: true, queued: false, reason: "disabled" } };
    }
    if (!config.mcpUrl || !config.mcpToken) {
      return { status: 503, body: { ok: false, error: "mautic_mcp_not_configured" } };
    }

    let lastTransient: { reason: string } | null = null;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const result = await performRegistration(email);
      if (result.ok) {
        return { status: 202, body: { ok: true, queued: true, action: result.action } };
      }
      if (!result.retryable) {
        return { status: 202, body: { ok: true, queued: false, reason: result.reason } };
      }
      lastTransient = { reason: result.reason };
      if (attempt < maxAttempts - 1) {
        const delay = Math.min(250, 10 * Math.pow(5, attempt));
        await new Promise<void>((resolve) => setTimeout(resolve, delay));
      }
    }
    return {
      status: 502,
      body: {
        ok: false,
        retryable: true,
        attempts: maxAttempts,
        reason: lastTransient?.reason ?? "transient_failure",
      },
    };
  }

  // Durable consumer: claims persisted outbox rows, delivers via the scoped Mautic
  // MCP path, then acknowledges success/retry/dead-letter through Supabase RPC.
  const supabaseUrl = (config.supabaseUrl ?? "").trim().replace(/\/+$/, "");
  const supabaseAnonKey = (config.supabaseAnonKey ?? "").trim();
  const drainBatchSize = Math.max(1, Math.min(100, config.drainBatchSize ?? 10));
  const consumerEnabled = Boolean(supabaseUrl && supabaseAnonKey && config.webhookSecret);

  interface ClaimedEvent {
    id: string;
    user_id: string;
    email: string;
    confirmed_at: string;
    previous_confirmed_at: string | null;
    attempt_count: number;
  }

  async function rpc(name: string, args: Record<string, unknown>): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), config.timeoutMs ?? 5_000);
    try {
      const response = await fetchImpl(`${supabaseUrl}/rest/v1/rpc/${name}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          apikey: supabaseAnonKey,
          authorization: `Bearer ${supabaseAnonKey}`,
        },
        body: JSON.stringify(args),
        signal: controller.signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`supabase rpc ${name} failed (${response.status}): ${text}`);
      }
      return await response.json();
    } finally {
      clearTimeout(timeout);
    }
  }

  async function claimEvents(): Promise<ClaimedEvent[]> {
    if (!consumerEnabled) return [];
    const rows = await rpc("zari_claim_registration_events", {
      p_secret: config.webhookSecret,
      p_limit: drainBatchSize,
    });
    return Array.isArray(rows) ? (rows as ClaimedEvent[]) : [];
  }

  async function completeEvent(
    id: string,
    success: boolean,
    error: string | null,
    retryable: boolean,
  ): Promise<void> {
    if (!consumerEnabled) return;
    await rpc("zari_complete_registration_event", {
      p_secret: config.webhookSecret,
      p_id: id,
      p_success: success,
      p_error: error,
      p_retryable: retryable,
    });
  }

  async function processClaimedEvent(event: ClaimedEvent): Promise<"succeeded" | "failed" | "dead"> {
    const email = normalizeEmail(event.email);
    if (!email) {
      await completeEvent(event.id, false, "invalid_email", false);
      return "dead";
    }
    const result = await performRegistration(email);
    if (result.ok) {
      await completeEvent(event.id, true, null, true);
      return "succeeded";
    }
    await completeEvent(event.id, false, result.reason, result.retryable);
    return result.retryable ? "failed" : "dead";
  }

  let drainPromise: Promise<{ claimed: number; succeeded: number; failed: number; dead: number }> | null = null;

  async function drainOnce(): Promise<{ claimed: number; succeeded: number; failed: number; dead: number }> {
    if (drainPromise) return drainPromise;
    const promise = (async () => {
      const summary = { claimed: 0, succeeded: 0, failed: 0, dead: 0 };
      if (!consumerEnabled) return summary;
      let claimed: ClaimedEvent[] = [];
      try {
        claimed = await claimEvents();
      } catch {
        return summary;
      }
      summary.claimed = claimed.length;
      for (const event of claimed) {
        try {
          const outcome = await processClaimedEvent(event);
          if (outcome === "succeeded") summary.succeeded += 1;
          else if (outcome === "failed") summary.failed += 1;
          else summary.dead += 1;
        } catch {
          try {
            await completeEvent(event.id, false, "consumer_exception", true);
          } catch {
            // Best effort; the row will be reclaimed after the stale-processing timeout.
          }
          summary.failed += 1;
        }
      }
      return summary;
    })();
    drainPromise = promise;
    try {
      return await promise;
    } finally {
      drainPromise = null;
    }
  }

  async function handleDrain(input: { secretHeader: string | null }): Promise<{
    status: number;
    body: Record<string, unknown>;
  }> {
    if (!config.webhookSecret) {
      return { status: 503, body: { ok: false, error: "registration_not_configured" } };
    }
    if (!constantTimeEqual(input.secretHeader ?? "", config.webhookSecret)) {
      return { status: 401, body: { ok: false } };
    }
    if (!consumerEnabled) {
      return { status: 503, body: { ok: false, error: "registration_consumer_not_configured" } };
    }
    const summary = await drainOnce();
    return { status: 200, body: { ok: true, ...summary } };
  }

  return { handleWebhook, drainOnce, handleDrain };
}

export async function handleMauticRegistrationWebhook(
  request: Request,
  config: MauticRegistrationConfig,
  deps: { fetchImpl?: typeof fetch; now?: () => number } = {},
): Promise<Response> {
  const service = createMauticRegistrationService({
    ...config,
    fetchImpl: deps.fetchImpl ?? config.fetchImpl,
    now: deps.now ?? config.now,
  });
  const result = await service.handleWebhook({
    method: request.method,
    secretHeader: request.headers.get("x-mautic-webhook-secret"),
    rawBody: await request.text(),
  });
  const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
  if (result.headers?.allow) headers.Allow = result.headers.allow;
  return new Response(JSON.stringify(result.body), { status: result.status, headers });
}

export type { Logger };
