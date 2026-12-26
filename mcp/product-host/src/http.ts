// HTTP surface:
//   GET  /health                                  public liveness/readiness
//   GET  /__release.json                          public runtime provenance (repo + exact commit)
//   GET  /                                        public service info
//   GET  /.well-known/oauth-protected-resource    RFC 9728 protected-resource metadata
//   GET  /.well-known/oauth-protected-resource/mcp  the same document at the resource's path-aware URI
//   POST /mcp                                     Streamable HTTP MCP (stateless, bearer auth)
//   GET  /api/tasks                               list the caller's personal tasks
//   POST /api/tasks                               create a personal task
//   PATCH /api/tasks/<uuid>                        update/archive/reopen a personal task
//   GET/DELETE /mcp                               405 by design (no SSE stream, no sessions)
//
// Requests without a valid Supabase Auth access token return 401 with the
// RFC 9728 challenge pointing at the metadata document above. The API is the
// same owner-scoped domain service the MCP task tools use.

import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { AuthError, type AuthenticatedActor, type Authenticator } from "./auth.ts";
import {
  RELEASE_SOURCE,
  SERVICE_NAME,
  SERVICE_VERSION,
  parseSourceCommit,
  type Config,
} from "./config.ts";
import type { Logger } from "./logger.ts";
import { createProductMcpServer } from "./mcp-server.ts";
import { InvalidArgumentError, PostgrestError, type SprawnoscRepository } from "./supabase.ts";
import {
  TASKS_LIMIT_DEFAULT,
  TaskNotFoundError,
  TaskVersionConflictError,
  type ManageTaskCommand,
  type TaskService,
} from "./tasks.ts";
import { TeamEnrollmentError, type TeamService } from "./teams.ts";
import type { TeamTaskService } from "./team-tasks.ts";
import {
  MauticUnavailableError,
  MauticDuplicateContactError,
  MauticUpstreamError,
  type ContactInput,
  type MauticContactsService,
} from "./mautic-contacts.ts";
import {
  GoogleConsentError,
  GoogleIdempotencyConflictError,
  GoogleNotConnectedError,
  GoogleOAuthError,
  GooglePermissionError,
  GoogleReconnectRequiredError,
  GoogleUpstreamError,
  GoogleWriteInProgressError,
  type GoogleIntegrationService,
} from "./google-integrations.ts";

const MAX_BODY_BYTES = 256 * 1024;

// CORS is limited to the Product Web origin and the personal-task API. The
// preflight is answered before authentication because a browser never sends
// the bearer token on OPTIONS. Methods and headers are exactly what the Product
// Web task client uses (plus the cache headers browsers may add for
// `cache: "no-store"`); nothing is wildcarded and credentials mode stays off
// because the API authenticates with an Authorization header, not cookies.
const CORS_METHODS = "GET, POST, PATCH";
const CORS_HEADERS = "authorization, content-type, cache-control, pragma";
const CORS_MAX_AGE_SECONDS = 600;

const GOOGLE_INTEGRATION_PREFIX = "/api/integrations/google";
const MAUTIC_PREFIX = "/api/mautic";

function isApiPath(pathname: string): boolean {
  return (
    pathname === "/api/tasks" ||
    pathname.startsWith("/api/tasks/") ||
    pathname === GOOGLE_INTEGRATION_PREFIX ||
    pathname.startsWith(`${GOOGLE_INTEGRATION_PREFIX}/`) ||
    pathname === MAUTIC_PREFIX ||
    pathname.startsWith(`${MAUTIC_PREFIX}/`)
  );
}

export interface AppDeps {
  config: Config;
  logger: Logger;
  authenticate: Authenticator;
  repository: SprawnoscRepository;
  tasks: TaskService;
  teamTasks: TeamTaskService;
  teams: TeamService;
  googleIntegration?: GoogleIntegrationService | undefined;
  mauticContacts?: MauticContactsService | undefined;
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...headers,
  });
  res.end(body);
}

function protectedResourceMetadata(config: Config): Record<string, unknown> {
  return {
    // The same identifier OAuth tokens must be audience-bound to.
    resource: config.resourceAudience,
    // Client-visible origin on purpose: the internal Supabase service URL is
    // not resolvable by any MCP client.
    authorization_servers: [`${config.supabasePublicUrl}/auth/v1`],
    bearer_methods_supported: ["header"],
    // Only scopes the shared Supabase Auth can actually issue tokens for.
    scopes_supported: ["email", "profile"],
  };
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.byteLength;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "request body too large");
    chunks.push(buffer);
  }
  if (size === 0) throw new HttpError(400, "request body is required");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "request body is not valid JSON");
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new InvalidArgumentError("request body must be a JSON object");
  }
  return value as Record<string, unknown>;
}

function readString(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new InvalidArgumentError(`${field} must be a string`);
  return value;
}

function readNullableString(
  record: Record<string, unknown>,
  field: string,
): string | null | undefined {
  const value = record[field];
  if (value === undefined || value === null || typeof value === "string") {
    return value;
  }
  throw new InvalidArgumentError(`${field} must be a string or null`);
}

function readNumber(record: Record<string, unknown>, field: string): number | undefined {
  const value = record[field];
  if (value === undefined) return undefined;
  if (typeof value !== "number") throw new InvalidArgumentError(`${field} must be a number`);
  return value;
}

function intParam(raw: string | null, fallback: number, name: string): number {
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new InvalidArgumentError(`${name} must be an integer`);
  return value;
}

const MAUTIC_CONTACT_FIELDS = ["email", "firstName", "lastName", "phone", "company", "position"] as const;

function rejectUnknownKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  const unknown = Object.keys(record).find((key) => !allowed.includes(key));
  if (unknown) throw new InvalidArgumentError(`unsupported field: ${unknown}`);
}

function readContactInput(record: Record<string, unknown>): ContactInput {
  rejectUnknownKeys(record, MAUTIC_CONTACT_FIELDS);
  const contact: ContactInput = {};
  for (const field of MAUTIC_CONTACT_FIELDS) {
    if (record[field] !== undefined) {
      if (typeof record[field] !== "string" || (record[field] as string).length > 320) {
        throw new InvalidArgumentError(`${field} must be a string no longer than 320 characters`);
      }
      contact[field] = (record[field] as string).trim();
    }
  }
  if (contact.email !== undefined && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(contact.email)) {
    throw new InvalidArgumentError("email must be a valid address");
  }
  if (Object.keys(contact).length === 0) throw new InvalidArgumentError("at least one contact field is required");
  return contact;
}

function positiveId(raw: string): number {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new InvalidArgumentError("contact id must be a positive integer");
  return value;
}

function mauticSearch(req: IncomingMessage): string | undefined {
  const search = new URL(req.url ?? "/", "http://localhost").searchParams.get("search") ?? undefined;
  if (search !== undefined && search.length > 200) {
    throw new InvalidArgumentError("search must be at most 200 characters");
  }
  return search;
}

export function createApp(deps: AppDeps): Server {
  const { config, logger, authenticate, repository, tasks, teamTasks, teams, googleIntegration, mauticContacts } = deps;
  const challenge = `Bearer resource_metadata="${config.publicOrigin}/.well-known/oauth-protected-resource"`;

  /**
   * Enroll the authenticated caller before any Product surface runs.
   * product_team_bootstrap() is idempotent and database-enforced, so repeated
   * and concurrent requests converge on one team; an identity it cannot enroll
   * is refused instead of being served unenrolled.
   */
  async function enrollCaller(
    accessToken: string,
    res: ServerResponse,
    surface: string,
  ): Promise<boolean> {
    try {
      await teams.ensure(accessToken);
      return true;
    } catch (error) {
      if (error instanceof TeamEnrollmentError) {
        logger.warn("team enrollment failed", { surface, reason: error.reason });
        if (error.reason === "identity") {
          sendJson(res, 403, {
            error: "team_enrollment_required",
            error_description: "a confirmed email identity is required to join a team",
          });
        } else if (error.reason === "unauthorized") {
          sendJson(res, 401, { error: "invalid_token" }, { "www-authenticate": challenge });
        } else if (error.reason === "forbidden") {
          sendJson(res, 403, { error: "forbidden" });
        } else {
          sendJson(res, 502, { error: "upstream_error" });
        }
        return false;
      }
      logger.error("unhandled team enrollment failure", {
        surface,
        reason: error instanceof Error ? error.name : typeof error,
      });
      sendJson(res, 500, { error: "internal_error" });
      return false;
    }
  }

  /** Authenticate and enroll the caller; returns the token and actor, or null after answering. */
  async function authenticateCaller(
    req: IncomingMessage,
    res: ServerResponse,
    surface: string,
  ): Promise<{ accessToken: string; actor: AuthenticatedActor } | null> {
    let actor: AuthenticatedActor;
    try {
      actor = await authenticate(req.headers.authorization);
      logger.debug(`${surface} request`, { actor: actor.sub, method: req.method });
    } catch (error) {
      const reason = error instanceof AuthError ? error.reason : "invalid_token";
      logger.warn(`rejected ${surface} request`, { reason });
      sendJson(
        res,
        401,
        { error: "invalid_token", error_description: "a valid Supabase Auth access token is required" },
        { "www-authenticate": challenge },
      );
      return null;
    }
    const accessToken = extractToken(req.headers.authorization);
    return (await enrollCaller(accessToken, res, surface)) ? { accessToken, actor } : null;
  }

  async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const caller = await authenticateCaller(req, res, "mcp");
    if (caller === null) return;

    const body = await readJsonBody(req);

    const mcpServer = createProductMcpServer({
      repository,
      tasks,
      teamTasks,
      teamTasksPocEnabled: config.teamTasksPocEnabled,
      teams,
      googleIntegration,
      userId: caller.actor.sub,
      accessToken: caller.accessToken,
      logger,
      environment: config.environment,
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      void mcpServer.close().catch(() => {});
    };
    res.on("close", close);

    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  function sendApiError(res: ServerResponse, error: unknown): void {
    if (error instanceof InvalidArgumentError) {
      sendJson(res, 400, { error: "invalid_request", message: error.message });
      return;
    }
    if (error instanceof TaskNotFoundError) {
      sendJson(res, 404, { error: "not_found" });
      return;
    }
    if (error instanceof TaskVersionConflictError) {
      sendJson(res, 409, {
        error: "version_conflict",
        current_version: error.currentVersion,
      });
      return;
    }
    if (error instanceof GoogleNotConnectedError) {
      sendJson(res, 409, { error: "google_not_connected" });
      return;
    }
    if (error instanceof GoogleReconnectRequiredError) {
      sendJson(res, 409, { error: "google_reconnect_required" });
      return;
    }
    if (error instanceof GoogleConsentError) {
      sendJson(res, 409, { error: "google_consent_required" });
      return;
    }
    if (error instanceof GoogleOAuthError) {
      sendJson(res, 400, { error: "google_oauth_failed" });
      return;
    }
    if (error instanceof GooglePermissionError) {
      sendJson(res, 403, { error: "google_permission_denied" });
      return;
    }
    if (error instanceof GoogleWriteInProgressError) {
      sendJson(res, 409, { error: "google_write_in_progress", retryable: true });
      return;
    }
    if (error instanceof GoogleIdempotencyConflictError) {
      sendJson(res, 409, { error: "idempotency_conflict" });
      return;
    }
    if (error instanceof GoogleUpstreamError) {
      logger.warn("google integration upstream failure", {
        status: error.status,
        retryable: error.retryable,
      });
      const status = error.status === 429 ? 429 : 502;
      sendJson(res, status, { error: "google_upstream_error", retryable: error.retryable });
      return;
    }
    if (error instanceof MauticUnavailableError) {
      sendJson(res, 503, { error: "mautic_unavailable" });
      return;
    }
    if (error instanceof MauticDuplicateContactError) {
      sendJson(res, 409, { error: "contact_exists" });
      return;
    }
    if (error instanceof MauticUpstreamError) {
      logger.warn("mautic contacts upstream failure");
      sendJson(res, 502, { error: "mautic_upstream_error", retryable: true });
      return;
    }
    if (error instanceof HttpError) {
      sendJson(res, error.status, { error: error.message });
      return;
    }
    if (error instanceof PostgrestError) {
      logger.warn("api upstream failure", { status: error.status });
      if (error.status === 401) {
        sendJson(res, 401, { error: "invalid_token" }, { "www-authenticate": challenge });
      } else if (error.status === 403) {
        sendJson(res, 403, { error: "forbidden" });
      } else if (error.status === 404) {
        sendJson(res, 404, { error: "not_found" });
      } else {
        sendJson(res, 502, { error: "upstream_error" });
      }
      return;
    }
    logger.error("unhandled product api failure", {
      reason: error instanceof Error ? error.name : typeof error,
    });
    sendJson(res, 500, { error: "internal_error" });
  }

  async function handleTasksApi(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<void> {
    const caller = await authenticateCaller(req, res, "api");
    if (caller === null) return;
    const { accessToken } = caller;

    try {
      if (pathname === "/api/tasks" && req.method === "GET") {
        const url = new URL(req.url ?? "/", "http://localhost");
        const result = await tasks.list(accessToken, {
          status: url.searchParams.get("status") ?? undefined,
          limit: intParam(url.searchParams.get("limit"), TASKS_LIMIT_DEFAULT, "limit"),
          offset: intParam(url.searchParams.get("offset"), 0, "offset"),
        });
        sendJson(res, 200, result);
        return;
      }
      if (pathname === "/api/tasks" && req.method === "POST") {
        const record = asRecord(await readJsonBody(req));
        const task = await tasks.manage(accessToken, {
          action: "create",
          title: readString(record, "title"),
          description: readNullableString(record, "description"),
          dueAt: readNullableString(record, "dueAt"),
          idempotencyKey: readString(record, "idempotencyKey"),
        });
        sendJson(res, 201, { task });
        return;
      }
      const match = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
      if (match && req.method === "PATCH") {
        const record = asRecord(await readJsonBody(req));
        const action = readString(record, "action") ?? "update";
        const task = await tasks.manage(accessToken, {
          action: action as ManageTaskCommand["action"],
          taskId: match[1],
          expectedVersion: readNumber(record, "expectedVersion"),
          title: readString(record, "title"),
          description: readNullableString(record, "description"),
          dueAt: readNullableString(record, "dueAt"),
          status: readString(record, "status"),
        });
        sendJson(res, 200, { task });
        return;
      }
      sendJson(res, 405, { error: "method_not_allowed" }, { allow: "GET, POST, PATCH" });
    } catch (error) {
      sendApiError(res, error);
    }
  }

  async function handleGoogleIntegrationApi(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<void> {
    const caller = await authenticateCaller(req, res, "integrations");
    if (caller === null) return;
    const { accessToken, actor } = caller;
    try {
      if (pathname === `${GOOGLE_INTEGRATION_PREFIX}/status` && req.method === "GET") {
        if (!googleIntegration) {
          sendJson(res, 200, {
            configured: false,
            connected: false,
            status: "unavailable",
            googleEmail: null,
            timeZone: null,
            calendarReady: false,
            taskListReady: false,
          });
          return;
        }
        sendJson(res, 200, await googleIntegration.status(accessToken));
        return;
      }
      if (!googleIntegration) {
        sendJson(res, 503, { error: "google_integration_unavailable" });
        return;
      }
      if (pathname === `${GOOGLE_INTEGRATION_PREFIX}/connect` && req.method === "POST") {
        const record = asRecord(await readJsonBody(req));
        const result = await googleIntegration.startConnect(actor.sub, {
          timeZone: readString(record, "timeZone"),
        });
        sendJson(res, 200, result);
        return;
      }
      if (pathname === `${GOOGLE_INTEGRATION_PREFIX}/complete` && req.method === "POST") {
        const record = asRecord(await readJsonBody(req));
        const status = await googleIntegration.completeConnect(accessToken, actor.sub, {
          code: readString(record, "code") ?? "",
          state: readString(record, "state") ?? "",
        });
        sendJson(res, 200, status);
        return;
      }
      if (pathname === `${GOOGLE_INTEGRATION_PREFIX}/disconnect` && req.method === "POST") {
        sendJson(res, 200, await googleIntegration.disconnect(accessToken, actor.sub));
        return;
      }
      if (pathname === `${GOOGLE_INTEGRATION_PREFIX}/calendar/events` && req.method === "POST") {
        const record = asRecord(await readJsonBody(req));
        const result = await googleIntegration.createCalendarEvent(accessToken, actor.sub, {
          title: readString(record, "title") ?? "",
          description: readNullableString(record, "description"),
          location: readNullableString(record, "location"),
          start: readString(record, "start") ?? "",
          end: readString(record, "end") ?? "",
          timeZone: readString(record, "timeZone"),
          idempotencyKey: readString(record, "idempotencyKey") ?? "",
        });
        sendJson(res, 201, result);
        return;
      }
      if (pathname === `${GOOGLE_INTEGRATION_PREFIX}/tasks` && req.method === "POST") {
        const record = asRecord(await readJsonBody(req));
        const result = await googleIntegration.createTask(accessToken, actor.sub, {
          title: readString(record, "title") ?? "",
          notes: readNullableString(record, "notes"),
          due: readNullableString(record, "due"),
          idempotencyKey: readString(record, "idempotencyKey") ?? "",
        });
        sendJson(res, 201, result);
        return;
      }
      sendJson(res, 405, { error: "method_not_allowed" }, { allow: "GET, POST" });
    } catch (error) {
      sendApiError(res, error);
    }
  }

  async function handleMauticApi(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const caller = await authenticateCaller(req, res, "mautic");
    if (!caller) return;
    try {
      const overview = await teams.overview(caller.accessToken);
      const activeTeam = overview.teams.some((item) => item.retired_at === null);
      const leader = overview.members.some(
        (item) => item.user_id === caller.actor.sub && item.left_at === null && item.role === "druzynowy",
      );
      if (!activeTeam || !leader) {
        sendJson(res, 403, { error: "forbidden" });
        return;
      }
      if (!mauticContacts) {
        sendJson(res, 503, { error: "mautic_unavailable" });
        return;
      }
      const contactPath = /^\/api\/mautic\/contacts\/(\d+)$/.exec(pathname);
      const tagsPath = /^\/api\/mautic\/contacts\/(\d+)\/tags$/.exec(pathname);
      if (pathname === `${MAUTIC_PREFIX}/contacts` && req.method === "GET") {
        sendJson(res, 200, await mauticContacts.search(mauticSearch(req)));
        return;
      }
      if (pathname === `${MAUTIC_PREFIX}/contacts` && req.method === "POST") {
        const contact = readContactInput(asRecord(await readJsonBody(req)));
        if (!contact.email) throw new InvalidArgumentError("email is required to create a contact");
        sendJson(res, 201, await mauticContacts.create(contact));
        return;
      }
      if (contactPath && req.method === "GET") {
        sendJson(res, 200, await mauticContacts.get(positiveId(contactPath[1]!)));
        return;
      }
      if (contactPath && req.method === "PATCH") {
        sendJson(res, 200, await mauticContacts.update(
          positiveId(contactPath[1]!),
          readContactInput(asRecord(await readJsonBody(req))),
        ));
        return;
      }
      if (pathname === `${MAUTIC_PREFIX}/tags` && req.method === "GET") {
        sendJson(res, 200, await mauticContacts.tags(mauticSearch(req)));
        return;
      }
      if (tagsPath && req.method === "POST") {
        const record = asRecord(await readJsonBody(req));
        rejectUnknownKeys(record, ["tags"]);
        if (
          !Array.isArray(record.tags) ||
          record.tags.length < 1 ||
          record.tags.length > 20 ||
          record.tags.some((tag) => typeof tag !== "string" || !tag.trim() || tag.length > 100)
        ) {
          throw new InvalidArgumentError("tags must contain 1–20 non-empty tag names");
        }
        sendJson(res, 200, await mauticContacts.addTags(positiveId(tagsPath[1]!), record.tags as string[]));
        return;
      }
      sendJson(res, 405, { error: "method_not_allowed" }, { allow: "GET, POST, PATCH" });
    } catch (error) {
      sendApiError(res, error);
    }
  }

  return createServer((req, res) => {
    void (async () => {
      const method = req.method ?? "GET";
      const pathname = new URL(req.url ?? "/", "http://localhost").pathname.replace(/\/+$/, "") || "/";

      try {
        if (isApiPath(pathname)) {
          // The browser compares the whole Origin value, so only an exact match
          // gets CORS headers; every other origin is refused before auth and
          // before any data access. A request without Origin (curl, MCP
          // clients, server-to-server) is unaffected.
          res.setHeader("vary", "Origin");
          const origin = req.headers.origin;
          if (origin !== undefined) {
            if (origin !== config.productWebOrigin) {
              sendJson(res, 403, { error: "origin_not_allowed" });
              return;
            }
            res.setHeader("access-control-allow-origin", origin);
            if (method === "OPTIONS") {
              res.setHeader("access-control-allow-methods", CORS_METHODS);
              res.setHeader("access-control-allow-headers", CORS_HEADERS);
              res.setHeader("access-control-max-age", String(CORS_MAX_AGE_SECONDS));
              res.writeHead(204);
              res.end();
              return;
            }
          }
        }
        if (method === "GET" && pathname === "/health") {
          // `environment` lets an operator or the release canary confirm which
          // deployment answered without an authenticated MCP call. It is the
          // same informational MCP_ENVIRONMENT label the tool responses carry.
          sendJson(res, 200, {
            ok: true,
            name: SERVICE_NAME,
            version: SERVICE_VERSION,
            environment: config.environment,
          });
          return;
        }
        if (method === "GET" && pathname === "/__release.json") {
          // Runtime provenance, the same canonical schema as Product Web:
          // repository identity plus the exact commit this process started
          // from. Re-validated here, not only at config load, so this route
          // can never publish a branch name, short SHA or empty value. A
          // missing or malformed SOURCE_COMMIT fails closed and is never
          // echoed back.
          const commit = parseSourceCommit(config.sourceCommit ?? undefined);
          if (!commit) {
            sendJson(res, 503, { error: "release_provenance_unavailable" });
            return;
          }
          sendJson(res, 200, { commit, source: RELEASE_SOURCE });
          return;
        }
        if (method === "GET" && pathname === "/") {
          sendJson(res, 200, {
            name: SERVICE_NAME,
            version: SERVICE_VERSION,
            mcp: "/mcp",
            transport: "streamable-http (stateless)",
            auth: "Supabase Auth access token in the Authorization header",
          });
          return;
        }
        // RFC 9728 §3.1: for a resource with a path, clients derive the
        // metadata URI by inserting the well-known suffix before that path
        // (/.well-known/oauth-protected-resource/mcp). The root document stays
        // for clients that only probe the origin-wide location.
        if (
          method === "GET" &&
          (pathname === "/.well-known/oauth-protected-resource" ||
            pathname === "/.well-known/oauth-protected-resource/mcp")
        ) {
          sendJson(res, 200, protectedResourceMetadata(config));
          return;
        }
        if (pathname === "/mcp") {
          if (method !== "POST") {
            sendJson(res, 405, { error: "method_not_allowed" }, { allow: "POST" });
            return;
          }
          await handleMcp(req, res);
          return;
        }
        if (pathname === "/api/tasks" || pathname.startsWith("/api/tasks/")) {
          await handleTasksApi(req, res, pathname);
          return;
        }
        if (
          pathname === GOOGLE_INTEGRATION_PREFIX ||
          pathname.startsWith(`${GOOGLE_INTEGRATION_PREFIX}/`)
        ) {
          await handleGoogleIntegrationApi(req, res, pathname);
          return;
        }
        if (pathname === MAUTIC_PREFIX || pathname.startsWith(`${MAUTIC_PREFIX}/`)) {
          await handleMauticApi(req, res, pathname);
          return;
        }
        sendJson(res, 404, { error: "not_found" });
      } catch (error) {
        if (error instanceof HttpError) {
          if (!res.headersSent) sendJson(res, error.status, { error: error.message });
          else res.end();
          return;
        }
        logger.error("unhandled request failure", {
          path: pathname,
          reason: error instanceof Error ? error.name : typeof error,
        });
        if (!res.headersSent) sendJson(res, 500, { error: "internal_error" });
        else res.end();
      }
    })();
  });
}

function extractToken(header: string | undefined): string {
  const match = /^Bearer[ ]+(\S+)$/i.exec((header ?? "").trim());
  return match?.[1] ?? "";
}
