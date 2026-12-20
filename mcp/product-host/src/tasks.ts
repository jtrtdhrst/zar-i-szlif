// Owner-scoped personal tasks: one domain service shared by the MCP tools and
// the product HTTP API.
//
// Two deliberate constraints, same as the catalog adapter:
//   1. every request carries the *caller's* Supabase Auth access token, so RLS
//      decides which rows exist for that user;
//   2. the owner is never accepted from input — it comes from `auth.uid()` in
//      the database session. There is no service-role key here.

import {
  InvalidArgumentError,
  PostgrestError,
  RANGE_NOT_SATISFIABLE,
  equalityValue,
  parseTotalCount,
  parseUnsatisfiableRangeTotal,
  type RepositoryDeps,
  type SupabaseConfig,
} from "./supabase.ts";

export const TASK_STATUSES = ["open", "in_progress", "done", "archived"] as const;
export const MUTABLE_TASK_STATUSES = ["open", "in_progress", "done"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export type MutableTaskStatus = (typeof MUTABLE_TASK_STATUSES)[number];

export const TASKS_LIMIT_DEFAULT = 25;
export const TASKS_LIMIT_MAX = 100;
export const TASK_TITLE_MAX = 200;
export const TASK_DESCRIPTION_MAX = 4000;
export const TASK_IDEMPOTENCY_KEY_MIN = 8;
export const TASK_IDEMPOTENCY_KEY_MAX = 128;

// Safe DTO projection: never owner_id, never idempotency_key, no other columns.
export const TASK_DTO_COLUMNS = [
  "id",
  "title",
  "description",
  "status",
  "due_at",
  "version",
  "created_at",
  "updated_at",
  "archived_at",
].join(",");

export interface PersonalTask {
  id: string;
  title: string;
  description: string | null;
  status: string;
  due_at: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

export interface ListTasksParams {
  status?: string | undefined;
  limit: number;
  offset: number;
}

export interface ListTasksResult {
  items: PersonalTask[];
  /** Exact total matching rows, parsed from `Content-Range` like the catalog. */
  count: number;
  limit: number;
  offset: number;
}

export interface CreateTaskInput {
  title: string;
  description?: string | null;
  dueAt?: string | null;
  idempotencyKey?: string;
}

export interface MutateTaskInput {
  taskId: string;
  expectedVersion: number;
  /** Column allowlist only: title, description, due_at, status. */
  patch: Record<string, string | null>;
}

export interface ManageTaskCommand {
  action: "create" | "update" | "archive" | "reopen";
  taskId?: string;
  expectedVersion?: number;
  idempotencyKey?: string;
  title?: string;
  description?: string | null;
  dueAt?: string | null;
  status?: string;
}

export interface TaskRepository {
  list(accessToken: string, params: ListTasksParams): Promise<ListTasksResult>;
  create(accessToken: string, input: CreateTaskInput): Promise<PersonalTask>;
  mutate(accessToken: string, input: MutateTaskInput): Promise<PersonalTask>;
}

export interface TaskService {
  list(accessToken: string, params: ListTasksParams): Promise<ListTasksResult>;
  manage(accessToken: string, command: ManageTaskCommand): Promise<PersonalTask>;
}

export class TaskNotFoundError extends Error {
  constructor(message = "personal task not found") {
    super(message);
    this.name = "TaskNotFoundError";
  }
}

export class TaskVersionConflictError extends Error {
  readonly currentVersion: number;

  constructor(currentVersion: number, message?: string) {
    super(message ?? `personal task was modified concurrently: current version ${currentVersion}`);
    this.name = "TaskVersionConflictError";
    this.currentVersion = currentVersion;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]+$/;

function encodeParams(params: Array<[string, string]>): string {
  return params.map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join("&");
}

function tasksBaseUrl(config: SupabaseConfig): string {
  return `${config.url}/rest/v1/personal_tasks`;
}

export function listTasksUrl(config: SupabaseConfig, params: ListTasksParams): string {
  const query: Array<[string, string]> = [
    ["select", TASK_DTO_COLUMNS],
    ["order", "updated_at.desc,id.asc"],
  ];
  query.push([
    "status",
    params.status === undefined ? "neq.archived" : `eq.${equalityValue(params.status, "status")}`,
  ]);
  query.push(["limit", String(params.limit)]);
  query.push(["offset", String(params.offset)]);
  return `${tasksBaseUrl(config)}?${encodeParams(query)}`;
}

function taskIdFilter(taskId: string): [string, string] {
  return ["id", `eq.${taskId}`];
}

export function mutateTaskUrl(config: SupabaseConfig, input: MutateTaskInput): string {
  return `${tasksBaseUrl(config)}?${encodeParams([
    taskIdFilter(input.taskId),
    ["version", `eq.${input.expectedVersion}`],
    ["select", TASK_DTO_COLUMNS],
  ])}`;
}

export function taskByIdUrl(config: SupabaseConfig, taskId: string, columns: string): string {
  return `${tasksBaseUrl(config)}?${encodeParams([
    ["select", columns],
    taskIdFilter(taskId),
    ["limit", "1"],
  ])}`;
}

export function taskByIdempotencyKeyUrl(
  config: SupabaseConfig,
  idempotencyKey: string,
): string {
  return `${tasksBaseUrl(config)}?${encodeParams([
    ["select", TASK_DTO_COLUMNS],
    ["idempotency_key", `eq.${equalityValue(idempotencyKey, "idempotency_key")}`],
    ["limit", "1"],
  ])}`;
}

function asString(value: unknown, field: string): string {
  if (typeof value === "string") return value;
  throw new PostgrestError(0, `unexpected ${field} value in personal task response`);
}

function asNullableString(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  throw new PostgrestError(0, `unexpected ${field} value in personal task response`);
}

export function mapTaskRow(row: unknown): PersonalTask {
  if (row === null || typeof row !== "object" || Array.isArray(row)) {
    throw new PostgrestError(0, "unexpected row shape in personal task response");
  }
  const record = row as Record<string, unknown>;
  const version = record.version;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
    throw new PostgrestError(0, "unexpected version value in personal task response");
  }
  return {
    id: asString(record.id, "id"),
    title: asString(record.title, "title"),
    description: asNullableString(record.description, "description"),
    status: asString(record.status, "status"),
    due_at: asNullableString(record.due_at, "due_at"),
    version,
    created_at: asString(record.created_at, "created_at"),
    updated_at: asString(record.updated_at, "updated_at"),
    archived_at: asNullableString(record.archived_at, "archived_at"),
  };
}

function errorMessage(status: number, body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed !== null && typeof parsed === "object") {
      const message = (parsed as Record<string, unknown>).message;
      if (typeof message === "string" && message.trim() !== "") {
        return `personal task query failed (${status}): ${message}`;
      }
    }
  } catch {
    // Non-JSON error body (proxy HTML, empty body) — keep a generic message.
  }
  return `personal task query failed (${status})`;
}

interface RequestOptions {
  method?: "GET" | "POST" | "PATCH";
  body?: unknown;
  prefer?: string;
  emptyPageOnUnsatisfiableRange?: boolean;
}

export function createPersonalTaskRepository(deps: RepositoryDeps): TaskRepository {
  const { config } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 10_000;

  async function request(
    url: string,
    accessToken: string,
    options: RequestOptions = {},
  ): Promise<{ payload: unknown; contentRange: string | null; status: number }> {
    const method = options.method ?? "GET";
    const response = await fetchImpl(url, {
      method,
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

    const contentRange = response.headers.get("content-range");
    const body = await response.text();
    if (!response.ok) {
      if (
        options.emptyPageOnUnsatisfiableRange === true &&
        response.status === RANGE_NOT_SATISFIABLE &&
        parseUnsatisfiableRangeTotal(contentRange) !== null
      ) {
        return { payload: [], contentRange, status: response.status };
      }
      throw new PostgrestError(response.status, errorMessage(response.status, body));
    }
    if (body === "") return { payload: null, contentRange, status: response.status };
    try {
      return { payload: JSON.parse(body), contentRange, status: response.status };
    } catch {
      throw new PostgrestError(response.status, "personal task query returned a non-JSON body");
    }
  }

  function firstTask(payload: unknown): PersonalTask {
    if (!Array.isArray(payload) || payload.length === 0) {
      throw new PostgrestError(0, "personal task write returned no row");
    }
    return mapTaskRow(payload[0]);
  }

  async function findByKey(accessToken: string, key: string): Promise<PersonalTask | null> {
    const { payload } = await request(taskByIdempotencyKeyUrl(config, key), accessToken);
    if (!Array.isArray(payload)) {
      throw new PostgrestError(0, "personal task query did not return an array");
    }
    const row = payload[0];
    return row === undefined ? null : mapTaskRow(row);
  }

  async function currentVersion(accessToken: string, taskId: string): Promise<number | null> {
    const { payload } = await request(taskByIdUrl(config, taskId, "version"), accessToken);
    if (!Array.isArray(payload)) {
      throw new PostgrestError(0, "personal task query did not return an array");
    }
    const row = payload[0];
    if (row === undefined) return null;
    const version = (row as Record<string, unknown>).version;
    if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
      throw new PostgrestError(0, "unexpected version value in personal task response");
    }
    return version;
  }

  return {
    async list(accessToken, params) {
      const { payload, contentRange } = await request(listTasksUrl(config, params), accessToken, {
        prefer: "count=exact",
        emptyPageOnUnsatisfiableRange: true,
      });
      if (!Array.isArray(payload)) {
        throw new PostgrestError(0, "personal task query did not return an array");
      }
      return {
        items: payload.map(mapTaskRow),
        count: parseTotalCount(contentRange),
        limit: params.limit,
        offset: params.offset,
      };
    },

    async create(accessToken, input) {
      const body: Record<string, unknown> = { title: input.title };
      if (input.description !== undefined) body.description = input.description;
      if (input.dueAt !== undefined) body.due_at = input.dueAt;
      if (input.idempotencyKey !== undefined) body.idempotency_key = input.idempotencyKey;

      try {
        const { payload } = await request(
          `${tasksBaseUrl(config)}?${encodeParams([["select", TASK_DTO_COLUMNS]])}`,
          accessToken,
          { method: "POST", body, prefer: "return=representation" },
        );
        return firstTask(payload);
      } catch (error) {
        // A retry with the same idempotency key hits the unique constraint;
        // returning the row created by the first attempt makes retries safe.
        if (
          error instanceof PostgrestError &&
          error.status === 409 &&
          input.idempotencyKey !== undefined
        ) {
          const existing = await findByKey(accessToken, input.idempotencyKey);
          if (existing !== null) return existing;
        }
        throw error;
      }
    },

    async mutate(accessToken, input) {
      const { payload } = await request(mutateTaskUrl(config, input), accessToken, {
        method: "PATCH",
        body: input.patch,
        prefer: "return=representation",
      });
      if (!Array.isArray(payload)) {
        throw new PostgrestError(0, "personal task write did not return an array");
      }
      if (payload.length > 0) return mapTaskRow(payload[0]);

      // Nothing matched: either the version is stale or the row does not exist
      // for this caller (missing and foreign are deliberately indistinguishable).
      const current = await currentVersion(accessToken, input.taskId);
      if (current === null) throw new TaskNotFoundError(`personal task not found: ${input.taskId}`);
      throw new TaskVersionConflictError(current);
    },
  };
}

function requireString(value: string | undefined, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new InvalidArgumentError(`${field} is required`);
  }
  return value;
}

function normalizeTitle(raw: string | undefined): string {
  const title = requireString(raw, "title").trim();
  if (title.length > TASK_TITLE_MAX) {
    throw new InvalidArgumentError(`title must be at most ${TASK_TITLE_MAX} characters`);
  }
  return title;
}

function normalizeDescription(raw: string | null | undefined): string | null | undefined {
  if (raw === undefined || raw === null) return raw;
  if (raw.length > TASK_DESCRIPTION_MAX) {
    throw new InvalidArgumentError(`description must be at most ${TASK_DESCRIPTION_MAX} characters`);
  }
  return raw;
}

function normalizeDueAt(raw: string | null | undefined): string | null | undefined {
  if (raw === undefined || raw === null) return raw;
  if (typeof raw !== "string" || raw.trim() === "" || Number.isNaN(Date.parse(raw))) {
    throw new InvalidArgumentError("due_at must be an ISO 8601 date-time or null");
  }
  return raw;
}

function normalizeIdempotencyKey(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (
    raw.length < TASK_IDEMPOTENCY_KEY_MIN ||
    raw.length > TASK_IDEMPOTENCY_KEY_MAX ||
    !IDEMPOTENCY_KEY.test(raw)
  ) {
    throw new InvalidArgumentError(
      `idempotency_key must be ${TASK_IDEMPOTENCY_KEY_MIN}-${TASK_IDEMPOTENCY_KEY_MAX} ` +
        "characters of letters, digits, dot, underscore, colon or dash",
    );
  }
  return raw;
}

function normalizeTaskId(raw: string | undefined): string {
  if (typeof raw !== "string" || !UUID.test(raw)) {
    throw new InvalidArgumentError("task_id must be a UUID");
  }
  return raw;
}

function normalizeExpectedVersion(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) {
    throw new InvalidArgumentError("expected_version must be an integer >= 1");
  }
  return raw;
}

function normalizeStatus(raw: string | undefined): MutableTaskStatus {
  if (raw === undefined || !(MUTABLE_TASK_STATUSES as readonly string[]).includes(raw)) {
    throw new InvalidArgumentError(`status must be one of ${MUTABLE_TASK_STATUSES.join(", ")}`);
  }
  return raw as MutableTaskStatus;
}

function rejectPresent(command: ManageTaskCommand, action: string, fields: string[]): void {
  const record = command as unknown as Record<string, unknown>;
  const present = fields.filter((field) => record[field] !== undefined);
  if (present.length > 0) {
    throw new InvalidArgumentError(`${action} does not accept ${present.join(", ")}`);
  }
}

export function createTaskService(repository: TaskRepository): TaskService {
  return {
    async list(accessToken, params) {
      if (!Number.isSafeInteger(params.limit) || params.limit < 1 || params.limit > TASKS_LIMIT_MAX) {
        throw new InvalidArgumentError(`limit must be an integer between 1 and ${TASKS_LIMIT_MAX}`);
      }
      if (!Number.isSafeInteger(params.offset) || params.offset < 0) {
        throw new InvalidArgumentError("offset must be an integer >= 0");
      }
      if (
        params.status !== undefined &&
        !(TASK_STATUSES as readonly string[]).includes(params.status)
      ) {
        throw new InvalidArgumentError(`status must be one of ${TASK_STATUSES.join(", ")}`);
      }
      return repository.list(accessToken, params);
    },

    async manage(accessToken, command) {
      switch (command.action) {
        case "create": {
          rejectPresent(command, "create", [
            "taskId",
            "expectedVersion",
            "status",
          ]);
          const input: CreateTaskInput = { title: normalizeTitle(command.title) };
          const description = normalizeDescription(command.description);
          if (description !== undefined) input.description = description;
          const dueAt = normalizeDueAt(command.dueAt);
          if (dueAt !== undefined) input.dueAt = dueAt;
          const idempotencyKey = normalizeIdempotencyKey(command.idempotencyKey);
          if (idempotencyKey !== undefined) input.idempotencyKey = idempotencyKey;
          return repository.create(accessToken, input);
        }
        case "update": {
          rejectPresent(command, "update", ["idempotencyKey"]);
          const taskId = normalizeTaskId(command.taskId);
          const expectedVersion = normalizeExpectedVersion(command.expectedVersion);
          const patch: Record<string, string | null> = {};
          if (command.title !== undefined) patch.title = normalizeTitle(command.title);
          if (command.description !== undefined) {
            const description = normalizeDescription(command.description);
            if (description !== undefined) patch.description = description;
          }
          if (command.dueAt !== undefined) {
            const dueAt = normalizeDueAt(command.dueAt);
            if (dueAt !== undefined) patch.due_at = dueAt;
          }
          if (command.status !== undefined) patch.status = normalizeStatus(command.status);
          if (Object.keys(patch).length === 0) {
            throw new InvalidArgumentError(
              "update requires at least one of title, description, due_at or status",
            );
          }
          return repository.mutate(accessToken, { taskId, expectedVersion, patch });
        }
        case "archive":
        case "reopen": {
          rejectPresent(command, command.action, [
            "idempotencyKey",
            "title",
            "description",
            "dueAt",
            "status",
          ]);
          const taskId = normalizeTaskId(command.taskId);
          const expectedVersion = normalizeExpectedVersion(command.expectedVersion);
          const patch = { status: command.action === "archive" ? "archived" : "open" };
          return repository.mutate(accessToken, { taskId, expectedVersion, patch });
        }
        default: {
          throw new InvalidArgumentError(
            "action must be one of create, update, archive, reopen",
          );
        }
      }
    },
  };
}
