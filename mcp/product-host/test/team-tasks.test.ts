import test from "node:test";
import assert from "node:assert/strict";
import { CountUnavailableError, InvalidArgumentError } from "../src/supabase.ts";
import {
  TEAM_ACTIVITY_DTO_COLUMNS,
  TEAM_TASK_DTO_COLUMNS,
  TeamTaskVersionConflictError,
  createTeamTaskRepository,
  createTeamTaskService,
  getTeamActivityUrl,
  getTeamTaskUrl,
  listTeamTasksUrl,
} from "../src/team-tasks.ts";
import { createFetchStub } from "./helpers/postgrest.ts";

const config = { url: "https://test.supabase.invalid", anonKey: "test-anon-key" };
const token = "synthetic-caller-token";
const activityId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const taskId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const assigneeId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function activityRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: activityId,
    title: "Nocna gra",
    description: null,
    created_at: "2026-12-25T10:00:00Z",
    updated_at: "2026-12-25T10:00:00Z",
    team_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    created_by: assigneeId,
    ...overrides,
  };
}

function taskRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: taskId,
    activity_id: activityId,
    title: "Zabierz latarkę",
    description: null,
    status: "open",
    due_at: null,
    version: 1,
    created_at: "2026-12-25T10:00:00Z",
    updated_at: "2026-12-25T10:00:00Z",
    archived_at: null,
    team_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    assignee_id: assigneeId,
    created_by: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    idempotency_key: "create-task-01",
    ...overrides,
  };
}

function searchParams(url: string): URLSearchParams {
  return new URL(url).searchParams;
}

test("team read URLs request only privacy-safe DTO fields", () => {
  assert.equal(searchParams(getTeamActivityUrl(config, activityId)).get("select"), TEAM_ACTIVITY_DTO_COLUMNS);
  assert.equal(searchParams(getTeamTaskUrl(config, taskId)).get("select"), TEAM_TASK_DTO_COLUMNS);
  assert.deepEqual(TEAM_TASK_DTO_COLUMNS.split(","), [
    "id",
    "activity_id",
    "title",
    "description",
    "status",
    "due_at",
    "version",
    "created_at",
    "updated_at",
    "archived_at",
  ]);
  assert.equal(TEAM_TASK_DTO_COLUMNS.includes("assignee_id"), false);
  assert.equal(TEAM_TASK_DTO_COLUMNS.includes("created_by"), false);
  assert.equal(TEAM_TASK_DTO_COLUMNS.includes("idempotency_key"), false);
});

test("list scopes by fixed status and pagination and hides archived by default", () => {
  const url = listTeamTasksUrl(config, { limit: 10, offset: 20 });
  assert.equal(new URL(url).pathname, "/rest/v1/product_team_tasks");
  assert.equal(searchParams(url).get("status"), "neq.archived");
  assert.equal(searchParams(url).get("limit"), "10");
  assert.equal(searchParams(url).get("offset"), "20");
  assert.equal(searchParams(url).get("order"), "updated_at.desc,id.asc");
  assert.equal(
    searchParams(listTeamTasksUrl(config, { status: "done", limit: 5, offset: 0 })).get("status"),
    "eq.done",
  );
});

test("activity and task create use the caller token and read the stored safe DTO back", async () => {
  const stub = createFetchStub((url, init) => {
    if (url.endsWith("/rpc/product_team_activity_create")) {
      assert.deepEqual(JSON.parse(String(init.body)), {
        p_title: "Nocna gra",
        p_description: null,
      });
      return { body: JSON.stringify(activityId) };
    }
    if (url.endsWith("/rpc/product_team_task_create")) {
      assert.deepEqual(JSON.parse(String(init.body)), {
        p_activity_id: activityId,
        p_assignee_id: assigneeId,
        p_title: "Zabierz latarkę",
        p_description: null,
        p_due_at: null,
        p_idempotency_key: "create-task-01",
      });
      return { body: JSON.stringify(taskId) };
    }
    if (url.includes("/product_team_activities?")) return { body: [activityRow()] };
    if (url.includes("/product_team_tasks?")) return { body: [taskRow()] };
    throw new Error(`unexpected request ${url}`);
  });
  const repository = createTeamTaskRepository({ config, fetchImpl: stub.fetchImpl });

  const activity = await repository.createActivity(token, { title: "Nocna gra" });
  const task = await repository.createTask(token, {
    activityId,
    assigneeId,
    title: "Zabierz latarkę",
    idempotencyKey: "create-task-01",
  });

  assert.equal(activity.id, activityId);
  assert.equal(task.id, taskId);
  assert.equal("team_id" in activity, false);
  assert.equal("assignee_id" in task, false);
  assert.equal("created_by" in task, false);
  assert.equal("idempotency_key" in task, false);
  assert.equal(stub.calls.length, 4);
  for (const call of stub.calls) {
    assert.equal((call.init.headers as Record<string, string>).authorization, `Bearer ${token}`);
    assert.equal((call.init.headers as Record<string, string>).apikey, config.anonKey);
  }
});

test("list requests exact count and maps an out-of-range page", async () => {
  const stub = createFetchStub(() => ({
    status: 416,
    body: {},
    headers: { "content-range": "*/4" },
  }));
  const repository = createTeamTaskRepository({ config, fetchImpl: stub.fetchImpl });
  const page = await repository.listTasks(token, { limit: 25, offset: 10 });
  assert.deepEqual(page, { items: [], count: 4, limit: 25, offset: 10 });
  assert.equal((stub.calls[0]!.init.headers as Record<string, string>).prefer, "count=exact");
});

test("list maps only the safe task DTO and exact count", async () => {
  const stub = createFetchStub(() => ({
    body: [taskRow()],
    headers: { "content-range": "0-0/1" },
  }));
  const repository = createTeamTaskRepository({ config, fetchImpl: stub.fetchImpl });
  const page = await repository.listTasks(token, { status: "open", limit: 10, offset: 0 });
  assert.equal(page.count, 1);
  assert.equal(page.items[0]?.id, taskId);
  assert.equal("assignee_id" in page.items[0]!, false);
  assert.equal("created_by" in page.items[0]!, false);
  assert.equal(searchParams(stub.calls[0]!.url).get("status"), "eq.open");
});

test("list fails closed when PostgREST omits the exact total", async () => {
  const stub = createFetchStub(() => ({ body: [taskRow()] }));
  const repository = createTeamTaskRepository({ config, fetchImpl: stub.fetchImpl });
  await assert.rejects(
    repository.listTasks(token, { limit: 10, offset: 0 }),
    (error) => error instanceof CountUnavailableError && /team task response/.test(error.message),
  );
});

test("stale update reports the current task version without leaking its internal fields", async () => {
  const stub = createFetchStub((url) => {
    if (url.endsWith("/rpc/product_team_task_mutate")) {
      return { status: 409, body: { code: "40001", message: "stale" } };
    }
    return { body: [taskRow({ version: 4 })] };
  });
  const repository = createTeamTaskRepository({ config, fetchImpl: stub.fetchImpl });
  await assert.rejects(
    repository.mutateTask(token, {
      action: "update",
      taskId,
      expectedVersion: 2,
      status: "in_progress",
    }),
    (error) => error instanceof TeamTaskVersionConflictError && error.currentVersion === 4,
  );
  assert.equal(stub.calls.length, 2);
});

test("invalid task inputs fail before a PostgREST request", async () => {
  const stub = createFetchStub(() => ({ body: [] }));
  const service = createTeamTaskService(createTeamTaskRepository({ config, fetchImpl: stub.fetchImpl }));

  const invalid: Array<() => Promise<unknown>> = [
    () => service.createActivity(token, { title: " " }),
    () => service.createActivity(token, { title: "x".repeat(201) }),
    () => service.getActivity(token, "not-a-uuid"),
    () =>
      service.createTask(token, {
        activityId,
        assigneeId: "not-a-uuid",
        title: "valid",
        idempotencyKey: "create-task-01",
      }),
    () =>
      service.createTask(token, {
        activityId,
        assigneeId,
        title: "valid",
        idempotencyKey: "short",
      }),
    () =>
      service.createTask(token, {
        activityId,
        assigneeId,
        title: "valid",
        dueAt: "not-a-date",
        idempotencyKey: "create-task-01",
      }),
    () => service.listTasks(token, { limit: 0, offset: 0 }),
    () => service.listTasks(token, { limit: 101, offset: 0 }),
    () => service.listTasks(token, { limit: 25, offset: -1 }),
    () => service.listTasks(token, { limit: 25, offset: 0, status: "deleted" }),
    () =>
      service.manageTask(token, {
        action: "update",
        taskId,
        expectedVersion: 1,
        status: "archived",
      }),
    () =>
      service.manageTask(token, {
        action: "archive",
        taskId,
        expectedVersion: 0,
      }),
  ];

  for (const run of invalid) await assert.rejects(run, InvalidArgumentError);
  assert.equal(stub.calls.length, 0);
});
