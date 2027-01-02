// Authorized Product Host actions for Mautic contact tags and additive points.
//
// The browser calls the existing Product Host HTTP API with the caller Supabase
// access token. Product Host verifies the token, checks the fail-closed action
// allowlist, resolves the confirmed Supabase email, finds only that Mautic
// contact, preserves existing tags and adds points once through the existing
// Mautic MCP shared-key endpoints. Ambiguous point writes return an explicit
// uncertain result and are never retried automatically.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { MauticContactActionConfig } from "./config.ts";
import { InvalidArgumentError } from "./supabase.ts";

export class MauticActionForbiddenError extends Error {
  constructor(message = "Mautic contact action is not authorized") {
    super(message);
    this.name = "MauticActionForbiddenError";
  }
}

export class MauticEmailConfirmationError extends Error {
  constructor(message = "A confirmed Supabase email is required") {
    super(message);
    this.name = "MauticEmailConfirmationError";
  }
}

export class MauticContactNotFoundError extends Error {
  constructor(message = "Authorized Mautic contact was not found") {
    super(message);
    this.name = "MauticContactNotFoundError";
  }
}

export class MauticContactAmbiguousError extends Error {
  constructor(message = "Authorized Mautic contact scope is ambiguous") {
    super(message);
    this.name = "MauticContactAmbiguousError";
  }
}

export class MauticUpstreamError extends Error {
  readonly status: number;
  readonly retryable: boolean;

  constructor(status: number, retryable: boolean, message = "Mautic upstream request failed") {
    super(message);
    this.name = "MauticUpstreamError";
    this.status = status;
    this.retryable = retryable;
  }
}

export interface MauticContactActionInput {
  tags?: unknown;
  points?: unknown;
}

export interface MauticContactActionResult {
  ok: boolean;
  outcome: "applied" | "uncertain";
  contactId: number;
  tags: {
    requested: string[];
    existing: string[];
    added: string[];
    observed: string[];
    status: "not_requested" | "applied" | "uncertain";
  };
  points: {
    requested: number | null;
    before: number | null;
    observedAfter: number | null;
    status: "not_requested" | "not_attempted" | "applied" | "uncertain";
  };
  reconciliationRequired: boolean;
  message: string;
}

export interface MauticContactActionServiceDeps {
  config: MauticContactActionConfig;
  supabase: { url: string; anonKey: string };
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  log?: (...args: unknown[]) => void;
}

interface MauticContact {
  id: number;
  email: string;
  tags: string[];
  points: number | null;
}

interface McpSession {
  client: Client;
  transport: StreamableHTTPClientTransport;
  close(): Promise<void>;
}

function asObject(value: unknown): { [key: string]: unknown } | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as { [key: string]: unknown };
}

function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().toLowerCase();
  if (clean.length === 0 || Math.max(clean.length, 254) !== 254) return null;
  for (const ch of clean) {
    const code = ch.codePointAt(0) ?? 0;
    if (Math.min(code, 32) === code || code === 127) return null;
  }
  const parts = clean.split("@");
  if (parts.length !== 2) return null;
  const local = parts[0] ?? "";
  const domain = parts[1] ?? "";
  if (local.length === 0 || domain.length === 0 || !domain.includes(".")) return null;
  return clean;
}

function validTagName(tag: string): boolean {
  for (const ch of tag) {
    const code = ch.codePointAt(0) ?? 0;
    if (Math.min(code, 31) === code || code === 127) return false;
  }
  return true;
}

function normalizeTags(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || Math.min(raw.length, 20) !== raw.length) {
    throw new InvalidArgumentError("tags must be an array of at most 20 tag names");
  }
  const tags: string[] = [];
  const keys: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") throw new InvalidArgumentError("tags must contain only strings");
    const tag = item.trim();
    if (Math.max(tag.length, 1) !== tag.length || Math.min(tag.length, 100) !== tag.length) {
      throw new InvalidArgumentError("each tag must be 1-100 characters");
    }
    if (!validTagName(tag)) throw new InvalidArgumentError("tags must not contain control characters");
    const key = tag.toLowerCase();
    if (!keys.includes(key)) {
      keys.push(key);
      tags.push(tag);
    }
  }
  return tags;
}

function normalizePoints(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    throw new InvalidArgumentError("points must be a positive integer");
  }
  if (Math.max(raw, 1) !== raw || Math.min(raw, 1000) !== raw) {
    throw new InvalidArgumentError("points must be between 1 and 1000");
  }
  return raw;
}

function parsePoints(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isInteger(raw)) return raw;
  if (typeof raw === "string" && /^-?\d+$/.test(raw.trim())) return Number(raw.trim());
  return null;
}

function parseTags(raw: unknown): string[] | null {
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

function contactEmail(raw: unknown): string | null {
  const contact = asObject(raw);
  if (!contact) return null;
  const values: unknown[] = [];
  if (contact.email !== undefined && contact.email !== null) values.push(contact.email);
  const fields = asObject(contact.fields);
  if (fields) {
    const all = fields.all;
    if (Array.isArray(all)) {
      for (const field of all) {
        const entry = asObject(field);
        if (entry && entry.alias === "email") values.push(entry.value);
      }
    } else if (all !== undefined && all !== null) {
      const keyed = asObject(all);
      if (!keyed) return null;
      if (Object.prototype.hasOwnProperty.call(keyed, "email")) values.push(keyed.email);
    }
    if (fields.email !== undefined && fields.email !== null) values.push(fields.email);
  }
  if (values.length === 0) return null;
  const normalized = values.map(function (value: unknown) { return normalizeEmail(value); });
  if (normalized.some(function (value: string | null) { return value === null; })) return null;
  const unique = normalized.filter(function (value: string | null, index: number, array: Array<string | null>) {
    return array.indexOf(value) === index;
  });
  if (unique.length !== 1) return null;
  return unique[0] ?? null;
}

function parseContact(raw: unknown): MauticContact | null {
  const record = asObject(raw);
  if (!record) return null;
  const id = Number(record.id);
  if (!Number.isInteger(id) || Math.sign(id) !== 1) return null;
  const email = contactEmail(record);
  if (email === null) return null;
  const tags = parseTags(record.tags);
  if (tags === null) return null;
  return { id, email, tags, points: parsePoints(record.points) };
}

function parseSearchContacts(payload: unknown, expectedEmail: string): MauticContact {
  const root = asObject(payload);
  const totalRaw = root?.total;
  const total = typeof totalRaw === "number" ? totalRaw : typeof totalRaw === "string" && /^\d+$/.test(totalRaw.trim()) ? Number(totalRaw.trim()) : null;
  if (root && total !== null && Number.isInteger(total) && total === 0) {
    const rawContacts = root.contacts;
    const empty = rawContacts === undefined || rawContacts === null || (typeof rawContacts === "object" && Object.keys(rawContacts as { [key: string]: unknown }).length === 0);
    if (empty) throw new MauticContactNotFoundError();
    throw new MauticContactAmbiguousError();
  }
  if (root && total !== null && Number.isInteger(total) && Math.max(total, 1) !== 1) {
    throw new MauticContactAmbiguousError();
  }
  let rawContacts: unknown = payload;
  if (root && Object.prototype.hasOwnProperty.call(root, "contacts")) rawContacts = root.contacts;
  const contacts: MauticContact[] = [];
  if (Array.isArray(rawContacts)) {
    for (const item of rawContacts) {
      const parsed = parseContact(item);
      if (!parsed) throw new MauticContactAmbiguousError("Mautic contact search returned malformed data");
      contacts.push(parsed);
    }
  } else if (rawContacts && typeof rawContacts === "object") {
    for (const value of Object.values(rawContacts as { [key: string]: unknown })) {
      const parsed = parseContact(value);
      if (!parsed) throw new MauticContactAmbiguousError("Mautic contact search returned malformed data");
      contacts.push(parsed);
    }
  } else if (rawContacts !== undefined && rawContacts !== null) {
    throw new MauticContactAmbiguousError("Mautic contact search returned malformed data");
  }
  if (contacts.length === 0) throw new MauticContactNotFoundError();
  if (contacts.length !== 1) throw new MauticContactAmbiguousError();
  const contact = contacts[0]!;
  if (contact.email !== expectedEmail) throw new MauticContactAmbiguousError("Mautic contact email does not match the authenticated caller");
  return contact;
}

function parseTagDefinitions(payload: unknown): string[] | null {
  if (Array.isArray(payload)) return parseTags(payload);
  const record = asObject(payload);
  if (!record) return null;
  if (Object.prototype.hasOwnProperty.call(record, "tags")) {
    if (record.tags === undefined || record.tags === null) return [];
    return parseTags(record.tags);
  }
  if (Object.keys(record).length === 0) return [];
  return parseTags(record);
}

function extractJsonText(text: string): unknown | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall back to the first JSON object or array embedded after a label line.
  }
  const objIndex = trimmed.indexOf("{");
  const arrIndex = trimmed.indexOf("[");
  const candidates = [objIndex, arrIndex].filter(function (value: number) { return value >= 0; });
  if (candidates.length === 0) return null;
  const start = Math.min(...candidates);
  try {
    return JSON.parse(trimmed.slice(start));
  } catch {
    return null;
  }
}

function parseToolPayload(result: { [key: string]: unknown }): unknown {
  if (result.structuredContent !== undefined && result.structuredContent !== null) {
    return result.structuredContent;
  }
  const content = result.content;
  if (Array.isArray(content)) {
    for (const item of content) {
      const entry = asObject(item);
      if (entry && entry.type === "text" && typeof entry.text === "string") {
        const parsed = extractJsonText(entry.text);
        if (parsed !== null) return parsed;
      }
    }
  }
  return null;
}

function mapMcpError(error: unknown): MauticUpstreamError {
  if (error instanceof MauticUpstreamError) return error;
  if (error instanceof StreamableHTTPError) {
    const status = typeof error.code === "number" ? error.code : 0;
    const retryable = status === 0 || status === 429 || Math.floor(status / 100) === 5;
    return new MauticUpstreamError(status, retryable, "Mautic MCP request failed");
  }
  if (error instanceof Error && error.name === "McpError") {
    return new MauticUpstreamError(502, false, "Mautic MCP request failed");
  }
  return new MauticUpstreamError(0, true, "Mautic MCP request failed");
}

export interface MauticContactActionServiceContract {
  apply(accessToken: string, actor: { sub: string }, input: MauticContactActionInput): Promise<MauticContactActionResult>;
}

export class MauticContactActionService {
  private readonly config: MauticContactActionConfig;
  private readonly supabase: { url: string; anonKey: string };
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly log: (...args: unknown[]) => void;

  constructor(deps: MauticContactActionServiceDeps) {
    this.config = deps.config;
    this.supabase = deps.supabase;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.timeoutMs = deps.timeoutMs ?? 10_000;
    this.log = deps.log ?? console.log;
  }

  private async openSession(surface: "read" | "edit"): Promise<McpSession> {
    const url = new URL(this.config.baseUrl + "/mcp/mautic-" + surface);
    const fetchWithTimeout = (input: string | URL, init?: RequestInit): Promise<Response> => {
      const timeout = AbortSignal.timeout(this.timeoutMs);
      const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
      return this.fetchImpl(input, { ...init, signal });
    };
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: {
        headers: { authorization: "Bearer " + this.config.token },
      },
      fetch: fetchWithTimeout,
      reconnectionOptions: {
        initialReconnectionDelay: 1000,
        maxReconnectionDelay: 1000,
        reconnectionDelayGrowFactor: 1,
        maxRetries: 0,
      },
    });
    const client = new Client({ name: "zar-i-szlif-product-host", version: "0.2.0" });
    try {
      await client.connect(transport);
    } catch (error) {
      await transport.close().catch(function () { return undefined; });
      throw mapMcpError(error);
    }
    return {
      client,
      transport,
      close: async function () {
        try {
          await client.close();
        } catch {
          // Closing a failed transport must not mask the action result.
        }
      },
    };
  }

  private async callTool(session: McpSession, name: string, args: { [key: string]: unknown }): Promise<unknown> {
    try {
      const result = await session.client.callTool({ name, arguments: args });
      const record = asObject(result);
      if (!record) throw new MauticUpstreamError(502, false, "Mautic MCP returned no tool result");
      if (record.isError === true) throw new MauticUpstreamError(502, false, "Mautic MCP tool reported an error");
      return parseToolPayload(record);
    } catch (error) {
      throw mapMcpError(error);
    }
  }

  private async resolveConfirmedEmail(accessToken: string, actor: { sub: string }): Promise<string> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.supabase.url + "/auth/v1/user", {
        method: "GET",
        headers: {
          apikey: this.supabase.anonKey,
          authorization: "Bearer " + accessToken,
          accept: "application/json",
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new MauticUpstreamError(0, true, "Supabase user lookup failed");
    }
    if (response.status === 401 || response.status === 403) {
      throw new MauticEmailConfirmationError("Supabase session could not be revalidated");
    }
    if (!response.ok) {
      throw new MauticUpstreamError(response.status, response.status === 429 || Math.floor(response.status / 100) === 5, "Supabase user lookup failed");
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new MauticUpstreamError(502, false, "Supabase user lookup returned malformed data");
    }
    const user = asObject(body);
    if (!user) throw new MauticUpstreamError(502, false, "Supabase user lookup returned malformed data");
    if (user.id !== actor.sub) {
      throw new MauticEmailConfirmationError("Supabase user identity mismatch");
    }
    const confirmed = user.email_confirmed_at ?? user.confirmed_at;
    if (typeof confirmed !== "string" || confirmed.length === 0) {
      throw new MauticEmailConfirmationError();
    }
    const email = normalizeEmail(user.email);
    if (email === null) throw new MauticEmailConfirmationError();
    return email;
  }

  private async findAuthorizedContact(session: McpSession, email: string): Promise<MauticContact> {
    const searched = await this.callTool(session, "search_contacts", { search: "email:" + email, limit: 2 });
    const match = parseSearchContacts(searched, email);
    const raw = await this.callTool(session, "get_contact", { id: match.id });
    const contact = parseContact(raw);
    if (!contact) throw new MauticUpstreamError(502, false, "Mautic contact readback was malformed");
    if (contact.id !== match.id) throw new MauticContactAmbiguousError();
    if (contact.email !== email) throw new MauticContactAmbiguousError("Mautic contact email does not match the authenticated caller");
    return contact;
  }

  private async ensureTagDefinitions(session: McpSession, tags: string[]): Promise<void> {
    if (tags.length === 0) return;
    const listed = await this.callTool(session, "list_tags", { limit: 200 });
    const existing = parseTagDefinitions(listed);
    if (existing === null) throw new MauticUpstreamError(502, false, "Mautic tag list was malformed");
    const keys = existing.map(function (name: string) { return name.toLowerCase(); });
    for (const tag of tags) {
      const key = tag.toLowerCase();
      if (keys.includes(key)) continue;
      await this.callTool(session, "create_tag", { tag });
      keys.push(key);
    }
  }

  async apply(accessToken: string, actor: { sub: string }, input: MauticContactActionInput): Promise<MauticContactActionResult> {
    if (!this.config.allowedUserIds.includes(actor.sub)) {
      throw new MauticActionForbiddenError();
    }
    const requestedTags = normalizeTags(input.tags);
    const requestedPoints = normalizePoints(input.points);
    if (requestedTags.length === 0 && requestedPoints === null) {
      throw new InvalidArgumentError("at least one tag or a positive points value is required");
    }
    const email = await this.resolveConfirmedEmail(accessToken, actor);
    const readSession = await this.openSession("read");
    const editSessions: McpSession[] = [];
    const ensureEditSession = async (): Promise<McpSession> => {
      const existing = editSessions[0];
      if (existing) return existing;
      const session = await this.openSession("edit");
      editSessions.push(session);
      return session;
    };
    try {
      const contact = await this.findAuthorizedContact(readSession, email);
      const result: MauticContactActionResult = {
        ok: true,
        outcome: "applied",
        contactId: contact.id,
        tags: {
          requested: requestedTags,
          existing: contact.tags.slice(),
          added: [],
          observed: contact.tags.slice(),
          status: requestedTags.length === 0 ? "not_requested" : "applied",
        },
        points: {
          requested: requestedPoints,
          before: contact.points,
          observedAfter: null,
          status: requestedPoints === null ? "not_requested" : "not_attempted",
        },
        reconciliationRequired: false,
        message: "No Mautic write requested.",
      };
      let latest = contact;
      if (requestedTags.length !== 0) {
        const existingKeys = contact.tags.map(function (tag: string) { return tag.toLowerCase(); });
        const added = requestedTags.filter(function (tag: string) { return !existingKeys.includes(tag.toLowerCase()); });
        result.tags.added = added;
        if (added.length !== 0) {
          try {
            const edit = await ensureEditSession();
            await this.ensureTagDefinitions(edit, added);
            const union = contact.tags.slice();
            for (const tag of added) union.push(tag);
            await this.callTool(edit, "add_contact_tags", { contactId: contact.id, tags: union });
            const readbackRaw = await this.callTool(readSession, "get_contact", { id: contact.id });
            const readback = parseContact(readbackRaw);
            if (!readback || readback.email !== email) throw new MauticUpstreamError(502, false, "Mautic tag readback was malformed");
            const observed = readback.tags;
            const preserved = contact.tags.every(function (tag: string) {
              return observed.some(function (current: string) { return current.toLowerCase() === tag.toLowerCase(); });
            });
            const present = requestedTags.every(function (tag: string) {
              return observed.some(function (current: string) { return current.toLowerCase() === tag.toLowerCase(); });
            });
            if (!preserved || !present) throw new MauticUpstreamError(502, false, "Mautic tag readback mismatch");
            result.tags.observed = observed;
            latest = readback;
          } catch {
            result.ok = false;
            result.outcome = "uncertain";
            result.tags.status = "uncertain";
            result.reconciliationRequired = true;
            result.message = "The Mautic tag write has an uncertain outcome; reconcile in Mautic before retrying.";
            if (requestedPoints !== null) result.points.status = "not_attempted";
            this.log("mautic contact action uncertain during tag stage", { contactId: contact.id });
            return result;
          }
        }
      }
      if (requestedPoints !== null) {
        if (latest.points === null) {
          throw new MauticUpstreamError(502, false, "Mautic contact points could not be read before write");
        }
        const before = latest.points;
        result.points.before = before;
        try {
          const edit = await ensureEditSession();
          await this.callTool(edit, "add_contact_points", {
            contactId: contact.id,
            points: requestedPoints,
            eventName: "Zar i Szlif product action",
            actionName: "contact_action",
          });
          const afterRaw = await this.callTool(readSession, "get_contact", { id: contact.id });
          const after = parseContact(afterRaw);
          if (!after || after.email !== email) throw new MauticUpstreamError(502, false, "Mautic points readback was malformed");
          result.points.observedAfter = after.points;
          if (after.points === null || after.points !== before + requestedPoints) {
            throw new MauticUpstreamError(502, false, "Mautic points readback mismatch");
          }
          result.points.status = "applied";
        } catch {
          result.ok = false;
          result.outcome = "uncertain";
          result.points.status = "uncertain";
          result.reconciliationRequired = true;
          result.message = "The Mautic points write has an uncertain outcome; reconcile in native Mautic point history before retrying.";
          try {
            const observed = await this.findAuthorizedContact(readSession, email);
            result.points.observedAfter = observed.points;
          } catch {
            // Keep the uncertain result without a second write.
          }
          this.log("mautic contact action uncertain during points stage", { contactId: contact.id });
          return result;
        }
      }
      result.ok = true;
      result.outcome = "applied";
      result.message = requestedPoints === null ? "Tags were applied and read back from Mautic." : "Tags and points were applied and read back from Mautic.";
      this.log("mautic contact action applied", { contactId: contact.id });
      return result;
    } finally {
      for (const session of editSessions) await session.close();
      await readSession.close();
    }
  }
}

export function createMauticContactActionService(deps: MauticContactActionServiceDeps): MauticContactActionService {
  return new MauticContactActionService(deps);
}
