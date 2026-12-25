import {
  CountUnavailableError,
  InvalidArgumentError,
  RANGE_NOT_SATISFIABLE,
  equalityValue,
  parseUnsatisfiableRangeTotal,
  tryParseTotalCount,
  type RepositoryDeps,
} from "./supabase.ts";

export const TEAM_TASK_STATUSES = ["open", "in_progress", "done", "archived"] as const;
export const TEAM_TASK_MUTABLE_STATUSES = ["open", "in_progress", "done"] as const;
export const TEAM_TASKS_LIMIT_DEFAULT = 25;
export const TEAM_TASKS_LIMIT_MAX = 100;

const TITLE_MAX = 200;
const DESCRIPTION_MAX = 4000;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TeamActivity {
  id: string;
  title: string;
  description: string | null;
  created_at: string;
  updated_at: string;
}

export interface TeamTask {
  id: string;
  activity_id: string;
  title: string;
  description: string | null;
  status: (typeof TEAM_TASK_STATUSES)[number];
  due_at: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

export interface TeamTaskList {
  items: TeamTask[];
  count: number;
  limit: number;
  offset: number;
}

export class TeamActivityNotFoundError extends Error {
  constructor() {
    super("team activity not found");
    this.name = "TeamActivityNotFoundError";
  }
}

export class TeamTaskNotFoundError extends Error {
  constructor() {
    super("team task not found");
    this.name = "TeamTaskNotFoundError";
  }
}

export class TeamTaskVersionConflictError extends Error {
  readonly currentVersion: number;

  constructor(currentVersion: number) {
    super(`team task was modified concurrently: current version ${currentVersion}`);
    this.name = "TeamTaskVersionConflictError";
    this.currentVersion = currentVersion;
  }
}

class TeamTaskPostgrestError extends Error {
  readonly code: string | undefined;

  constructor(status: number, code?: string) {
    super(`team task request failed (${status})`);
    this.name = "TeamTaskPostgrestError";
    this.code = code;
  }
}

export interface TeamTaskListParams {
  status?: string;
  limit: number;
  offset: number;
}

export interface CreateTeamActivityInput {
  title: string;
  description?: string | null;
}

export interface CreateTeamTaskInput {
  activityId: string;
  assigneeId: string;
  title: string;
  description?: string | null;
  dueAt?: string | null;
  idempotencyKey: string;
}

export type ManageTeamTaskCommand =
  | {
      action: "update";
      taskId: string;
      expectedVersion: number;
      status: string;
    }
  | {
      action: "complete" | "archive";
      taskId: string;
      expectedVersion: number;
    };

export interface TeamTaskRepository {
  createActivity(accessToken: string, input: CreateTeamActivityInput): Promise<TeamActivity>;
  getActivity(accessToken: string, id: string): Promise<TeamActivity>;
  createTask(accessToken: string, input: CreateTeamTaskInput): Promise<TeamTask>;
  getTask(accessToken: string, id: string): Promise<TeamTask>;
  listTasks(accessToken: string, params: TeamTaskListParams): Promise<TeamTaskList>;
  mutateTask(accessToken: string, command: ManageTeamTaskCommand): Promise<TeamTask>;
}

export interface TeamTaskService {
  createActivity(accessToken: string, input: CreateTeamActivityInput): Promise<TeamActivity>;
  getActivity(accessToken: string, id: string): Promise<TeamActivity>;
  createTask(accessToken: string, input: CreateTeamTaskInput): Promise<TeamTask>;
  getTask(accessToken: string, id: string): Promise<TeamTask>;
  listTasks(accessToken: string, params: TeamTaskListParams): Promise<TeamTaskList>;
  manageTask(accessToken: string, command: ManageTeamTaskCommand): Promise<TeamTask>;
}

export const TEAM_ACTIVITY_DTO_COLUMNS = "id,title,description,created_at,updated_at";
export const TEAM_TASK_DTO_COLUMNS =
  "id,activity_id,title,description,status,due_at,version,created_at,updated_at,archived_at";

function encodeParams(params: Array<[string, string]>): string {
  return params.map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join("&");
}

function rowsUrl(config: RepositoryDeps["config"], table: string, params: Array<[string, string]>): string {
  return `${config.url}/rest/v1/${table}?${encodeParams(params)}`;
}

export function getTeamActivityUrl(config: RepositoryDeps["config"], id: string): string {
  return rowsUrl(config, "product_team_activities", [
    ["select", TEAM_ACTIVITY_DTO_COLUMNS],
    ["id", `eq.${id}`],
    ["limit", "1"],
  ]);
}

export function getTeamTaskUrl(config: RepositoryDeps["config"], id: string): string {
  return rowsUrl(config, "product_team_tasks", [
    ["select", TEAM_TASK_DTO_COLUMNS],
    ["id", `eq.${id}`],
    ["limit", "1"],
  ]);
}

export function listTeamTasksUrl(
  config: RepositoryDeps["config"],
  params: TeamTaskListParams,
): string {
  const query: Array<[string, string]> = [
    ["select", TEAM_TASK_DTO_COLUMNS],
    ["order", "updated_at.desc,id.asc"],
    [
      "status",
      params.status === undefined
        ? "neq.archived"
        : `eq.${equalityValue(params.status, "status")}`,
    ],
    ["limit", String(params.limit)],
    ["offset", String(params.offset)],
  ];
  return rowsUrl(config, "product_team_tasks", query);
}

function errorCode(body: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const code = (parsed as Record<string, unknown>).code;
      if (typeof code === "string") return code;
    }
  } catch {
    // Error bodies are intentionally not included in tool output.
  }
  return undefined;
}

function asString(value: unknown, field: string): string {
  if (typeof value === "string") return value;
  throw new Error(`invalid ${field} value from team task service`);
}

function asNullableString(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  return asString(value, field);
}

function mapActivityRow(row: unknown): TeamActivity {
  if (row === null || typeof row !== "object" || Array.isArray(row)) {
    throw new Error("invalid team activity row");
  }
  const value = row as Record<string, unknown>;
  return {
    id: asString(value.id, "id"),
    title: asString(value.title, "title"),
    description: asNullableString(value.description, "description"),
    created_at: asString(value.created_at, "created_at"),
    updated_at: asString(value.updated_at, "updated_at"),
  };
}

function mapTeamTaskRow(row: unknown): TeamTask {
  if (row === null || typeof row !== "object" || Array.isArray(row)) {
    throw new Error("invalid team task row");
  }
  const value = row as Record<string, unknown>;
  const status = value.status;
  const version = value.version;
  if (
    typeof status !== "string" ||
    !(TEAM_TASK_STATUSES as readonly string[]).includes(status) ||
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < 1
  ) {
    throw new Error("invalid team task state");
  }
  return {
    id: asString(value.id, "id"),
    activity_id: asString(value.activity_id, "activity_id"),
    title: asString(value.title, "title"),
    description: asNullableString(value.description, "description"),
    status: status as TeamTask["status"],
    due_at: asNullableString(value.due_at, "due_at"),
    version,
    created_at: asString(value.created_at, "created_at"),
    updated_at: asString(value.updated_at, "updated_at"),
    archived_at: asNullableString(value.archived_at, "archived_at"),
  };
}

interface RequestOptions {
  method?: "GET" | "POST";
  body?: unknown;
  prefer?: string;
  emptyPageOnUnsatisfiableRange?: boolean;
}

export function createTeamTaskRepository(deps: RepositoryDeps): TeamTaskRepository {
  const { config } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 10_000;

  async function request(
    url: string,
    accessToken: string,
    options: RequestOptions = {},
  ): Promise<{ payload: unknown; contentRange: string | null }> {
    const response = await fetchImpl(url, {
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
    const contentRange = response.headers.get("content-range");
    const body = await response.text();
    if (
      options.emptyPageOnUnsatisfiableRange === true &&
      response.status === RANGE_NOT_SATISFIABLE &&
      parseUnsatisfiableRangeTotal(contentRange) !== null
    ) {
      return { payload: [], contentRange };
    }
    if (!response.ok) {
      throw new TeamTaskPostgrestError(response.status, errorCode(body));
    }
    if (body === "") return { payload: null, contentRange };
    try {
      return { payload: JSON.parse(body), contentRange };
    } catch {
      throw new Error("team task service returned a non-JSON response");
    }
  }

  async function rpc(accessToken: string, functionName: string, body: unknown): Promise<string> {
    const { payload } = await request(
      `${config.url}/rest/v1/rpc/${functionName}`,
      accessToken,
      { method: "POST", body },
    );
    if (typeof payload !== "string" || !UUID.test(payload)) {
      throw new Error("team task operation returned no identifier");
    }
    return payload;
  }

  async function findActivity(accessToken: string, id: string): Promise<TeamActivity | null> {
    const { payload } = await request(getTeamActivityUrl(config, id), accessToken);
    if (!Array.isArray(payload)) throw new Error("team activity query returned no rows");
    return payload.length === 0 ? null : mapActivityRow(payload[0]);
  }

  async function findTask(accessToken: string, id: string): Promise<TeamTask | null> {
    const { payload } = await request(getTeamTaskUrl(config, id), accessToken);
    if (!Array.isArray(payload)) throw new Error("team task query returned no rows");
    return payload.length === 0 ? null : mapTeamTaskRow(payload[0]);
  }

  return {
    async createActivity(accessToken, input) {
      const id = await rpc(accessToken, "product_team_activity_create", {
        p_title: input.title,
        p_description: input.description ?? null,
      });
      const activity = await findActivity(accessToken, id);
      if (activity === null) throw new TeamActivityNotFoundError();
      return activity;
    },

    async getActivity(accessToken, id) {
      const activity = await findActivity(accessToken, id);
      if (activity === null) throw new TeamActivityNotFoundError();
      return activity;
    },

    async createTask(accessToken, input) {
      const id = await rpc(accessToken, "product_team_task_create", {
        p_activity_id: input.activityId,
        p_assignee_id: input.assigneeId,
        p_title: input.title,
        p_description: input.description ?? null,
        p_due_at: input.dueAt ?? null,
        p_idempotency_key: input.idempotencyKey,
      });
      const task = await findTask(accessToken, id);
      if (task === null) throw new TeamTaskNotFoundError();
      return task;
    },

    async getTask(accessToken, id) {
      const task = await findTask(accessToken, id);
      if (task === null) throw new TeamTaskNotFoundError();
      return task;
    },

    async listTasks(accessToken, params) {
      const { payload, contentRange } = await request(
        listTeamTasksUrl(config, params),
        accessToken,
        { prefer: "count=exact", emptyPageOnUnsatisfiableRange: true },
      );
      const unsatisfiableTotal = parseUnsatisfiableRangeTotal(contentRange);
      if (unsatisfiableTotal !== null) {
        return {
          items: [],
          count: unsatisfiableTotal,
          limit: params.limit,
          offset: params.offset,
        };
      }
      if (!Array.isArray(payload)) throw new Error("team task query returned no rows");
      const count = tryParseTotalCount(contentRange);
      if (count === null) {
        throw new CountUnavailableError(
          contentRange === null
            ? "team task response has no Content-Range header, so the total row count is unknown"
            : "team task response has an unparseable Content-Range total",
        );
      }
      return {
        items: payload.map(mapTeamTaskRow),
        count,
        limit: params.limit,
        offset: params.offset,
      };
    },

    async mutateTask(accessToken, command) {
      try {
        const id = await rpc(accessToken, "product_team_task_mutate", {
          p_task_id: command.taskId,
          p_expected_version: command.expectedVersion,
          p_action: command.action,
          p_status: command.action === "update" ? command.status : null,
        });
        const task = await findTask(accessToken, id);
        if (task === null) throw new TeamTaskNotFoundError();
        return task;
      } catch (error) {
        if (error instanceof TeamTaskPostgrestError && error.code === "P0002") {
          throw new TeamTaskNotFoundError();
        }
        if (error instanceof TeamTaskPostgrestError && error.code === "40001") {
          const current = await findTask(accessToken, command.taskId);
          if (current === null) throw new TeamTaskNotFoundError();
          throw new TeamTaskVersionConflictError(current.version);
        }
        throw error;
      }
    },
  };
}

function normalizeTitle(value: string, field: string): string {
  if (typeof value !== "string" || value.trim() === "" || value.trim().length > TITLE_MAX) {
    throw new InvalidArgumentError(`${field} must be 1-${TITLE_MAX} characters`);
  }
  return value.trim();
}

function normalizeDescription(value: string | null | undefined): string | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== "string" || value.length > DESCRIPTION_MAX) {
    throw new InvalidArgumentError(`description must be at most ${DESCRIPTION_MAX} characters`);
  }
  return value;
}

function normalizeUuid(value: string, field: string): string {
  if (typeof value !== "string" || !UUID.test(value)) {
    throw new InvalidArgumentError(`${field} must be a UUID`);
  }
  return value;
}

function normalizeDueAt(value: string | null | undefined): string | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== "string" || value.trim() === "" || Number.isNaN(Date.parse(value))) {
    throw new InvalidArgumentError("due_at must be an ISO 8601 date-time or null");
  }
  return value;
}

function normalizeVersion(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new InvalidArgumentError("expected_version must be an integer >= 1");
  }
  return value;
}

export function createTeamTaskService(repository: TeamTaskRepository): TeamTaskService {
  return {
    async createActivity(accessToken, input) {
      const title = normalizeTitle(input.title, "title");
      const description = normalizeDescription(input.description);
      return repository.createActivity(accessToken, { title, description });
    },

    async getActivity(accessToken, id) {
      return repository.getActivity(accessToken, normalizeUuid(id, "activity_id"));
    },

    async createTask(accessToken, input) {
      const idempotencyKey = input.idempotencyKey;
      if (typeof idempotencyKey !== "string" || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
        throw new InvalidArgumentError("idempotency_key must be 8-128 safe characters");
      }
      const description = normalizeDescription(input.description);
      const dueAt = normalizeDueAt(input.dueAt);
      return repository.createTask(accessToken, {
        activityId: normalizeUuid(input.activityId, "activity_id"),
        assigneeId: normalizeUuid(input.assigneeId, "assignee_id"),
        title: normalizeTitle(input.title, "title"),
        description,
        dueAt,
        idempotencyKey,
      });
    },

    async getTask(accessToken, id) {
      return repository.getTask(accessToken, normalizeUuid(id, "task_id"));
    },

    async listTasks(accessToken, params) {
      if (
        !Number.isSafeInteger(params.limit) ||
        params.limit < 1 ||
        params.limit > TEAM_TASKS_LIMIT_MAX
      ) {
        throw new InvalidArgumentError(`limit must be an integer between 1 and ${TEAM_TASKS_LIMIT_MAX}`);
      }
      if (!Number.isSafeInteger(params.offset) || params.offset < 0) {
        throw new InvalidArgumentError("offset must be an integer >= 0");
      }
      if (
        params.status !== undefined &&
        !(TEAM_TASK_STATUSES as readonly string[]).includes(params.status)
      ) {
        throw new InvalidArgumentError(`status must be one of ${TEAM_TASK_STATUSES.join(", ")}`);
      }
      return repository.listTasks(accessToken, params);
    },

    async manageTask(accessToken, command) {
      const taskId = normalizeUuid(command.taskId, "task_id");
      const expectedVersion = normalizeVersion(command.expectedVersion);
      if (
        command.action === "update" &&
        !(TEAM_TASK_MUTABLE_STATUSES as readonly string[]).includes(command.status)
      ) {
        throw new InvalidArgumentError(
          `status must be one of ${TEAM_TASK_MUTABLE_STATUSES.join(", ")}`,
        );
      }
      if (command.action !== "update" && command.action !== "complete" && command.action !== "archive") {
        throw new InvalidArgumentError("action must be update, complete or archive");
      }
      return repository.mutateTask(accessToken, { ...command, taskId, expectedVersion });
    },
  };
}
