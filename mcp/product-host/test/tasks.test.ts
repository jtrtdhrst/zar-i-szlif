import test from "node:test";
import assert from "node:assert/strict";
import {
  InvalidArgumentError,
  PostgrestError,
} from "../src/supabase.ts";
import {
  TASK_DTO_COLUMNS,
  TaskNotFoundError,
  TaskVersionConflictError,
  createPersonalTaskRepository,
  createTaskService,
  listTasksUrl,
  mapTaskRow,
  mutateTaskUrl,
  type ManageTaskCommand,
} from "../src/tasks.ts";
import { createFetchStub } from "./helpers/postgrest.ts";

const config = { url: "https://project.supabase.co", anonKey: "anon-key-for-tests" };
const accessToken = "caller-access-token";
const taskId = "a1b2c3d4-0000-4000-8000-000000000001";

function sampleTaskRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: taskId,
    title: "Kupić latarkę",
    description: "Prywatny opis",
    status: "open",
    due_at: null,
    version: 1,
    created_at: "2026-12-20T10:00:00+00:00",
    updated_at: "2026-12-20T10:00:00+00:00",
    archived_at: null,
    owner_id: "8f1c2b3a-4d5e-4f60-9a7b-1c2d3e4f5a6b",
    idempotency_key: "secret-key-123",
    ...overrides,
  };
}

function params(url: string): URLSearchParams {
  return new URL(url).searchParams;
}

function headers(init: RequestInit): Record<string, string> {
  return (init.headers ?? {}) as Record<string, string>;
}

test("list URL selects only the safe DTO columns and hides archived by default", () => {
  const url = listTasksUrl(config, { limit: 25, offset: 0 });
  assert.equal(url.startsWith("https://project.supabase.co/rest/v1/personal_tasks?"), true);
  assert.equal(params(url).get("select"), TASK_DTO_COLUMNS);
  assert.deepEqual(TASK_DTO_COLUMNS.split(","), [
    "id",
    "title",
    "description",
    "status",
    "due_at",
    "version",
    "created_at",
    "updated_at",
    "archived_at",
  ]);
  assert.equal(params(url).get("order"), "updated_at.desc,id.asc");
  assert.equal(params(url).get("status"), "neq.archived");
  assert.equal(params(url).get("limit"), "25");
  assert.equal(params(url).get("offset"), "0");

  const archived = listTasksUrl(config, { status: "archived", limit: 5, offset: 10 });
  assert.equal(params(archived).get("status"), "eq.archived");
  assert.equal(params(archived).get("limit"), "5");
  assert.equal(params(archived).get("offset"), "10");
});

test("mutate URL scopes by id and expected version, never by owner", () => {
  const url = mutateTaskUrl(config, {
    taskId,
    expectedVersion: 4,
    patch: { title: "x" },
  });
  assert.equal(params(url).get("id"), `eq.${taskId}`);
  assert.equal(params(url).get("version"), "eq.4");
  assert.equal(params(url).get("select"), TASK_DTO_COLUMNS);
  assert.equal(params(url).get("owner_id"), null);
});

test("row mapping exposes the allowlisted DTO only", () => {
  const task = mapTaskRow(sampleTaskRow());
  assert.deepEqual(Object.keys(task).sort(), [
    "archived_at",
    "created_at",
    "description",
    "due_at",
    "id",
    "status",
    "title",
    "updated_at",
    "version",
  ]);
  assert.equal("owner_id" in task, false);
  assert.equal("idempotency_key" in task, false);
});

test("list uses the caller bearer plus anon apikey and the exact total", async () => {
  const stub = createFetchStub(() => ({
    body: [sampleTaskRow()],
    headers: { "content-range": "0-0/1" },
  }));
  const repository = createPersonalTaskRepository({ config, fetchImpl: stub.fetchImpl });
  const result = await repository.list(accessToken, { limit: 25, offset: 0 });

  assert.equal(result.count, 1);
  assert.equal(result.items.length, 1);
  assert.equal(stub.calls.length, 1);
  const call = stub.calls[0]!;
  assert.equal(call.init.method, "GET");
  assert.equal(headers(call.init).authorization, `Bearer ${accessToken}`);
  assert.equal(headers(call.init).apikey, config.anonKey);
  assert.equal(headers(call.init).prefer, "count=exact");
});

test("an offset past the last row is an empty page with its total, not a failure", async () => {
  const stub = createFetchStub(() => ({
    status: 416,
    body: {},
    headers: { "content-range": "*/3" },
  }));
  const repository = createPersonalTaskRepository({ config, fetchImpl: stub.fetchImpl });
  const result = await repository.list(accessToken, { limit: 25, offset: 50 });
  assert.deepEqual(result.items, []);
  assert.equal(result.count, 3);
});

test("create posts only allowlisted fields and reads the representation back", async () => {
  const stub = createFetchStub(() => ({ body: [sampleTaskRow()] }));
  const repository = createPersonalTaskRepository({ config, fetchImpl: stub.fetchImpl });
  const task = await repository.create(accessToken, {
    title: "Kupić latarkę",
    description: "Prywatny opis",
    dueAt: "2026-12-24T18:00:00+00:00",
    idempotencyKey: "retry-key-1",
  });
  assert.equal(task.id, taskId);

  const call = stub.calls[0]!;
  assert.equal(call.init.method, "POST");
  assert.equal(headers(call.init).prefer, "return=representation");
  assert.equal(params(call.url).get("select"), TASK_DTO_COLUMNS);
  assert.deepEqual(JSON.parse(String(call.init.body)), {
    title: "Kupić latarkę",
    description: "Prywatny opis",
    due_at: "2026-12-24T18:00:00+00:00",
    idempotency_key: "retry-key-1",
  });
});

test("a retried create with the same idempotency key returns the first row", async () => {
  const stub = createFetchStub((_url, init) => {
    if (init.method === "POST") {
      return { status: 409, body: { message: "duplicate key value violates unique constraint" } };
    }
    return { body: [sampleTaskRow({ title: "Pierwsza próba" })] };
  });
  const repository = createPersonalTaskRepository({ config, fetchImpl: stub.fetchImpl });
  const task = await repository.create(accessToken, {
    title: "Druga próba",
    idempotencyKey: "retry-key-2",
  });

  assert.equal(task.title, "Pierwsza próba");
  assert.equal(stub.calls.length, 2);
  const retry = stub.calls[1]!;
  assert.equal(retry.init.method, "GET");
  assert.equal(params(retry.url).get("idempotency_key"), "eq.retry-key-2");
  assert.equal(params(retry.url).get("select"), TASK_DTO_COLUMNS);
});

test("a 409 without an idempotency key is not retried", async () => {
  const stub = createFetchStub(() => ({
    status: 409,
    body: { message: "duplicate key value violates unique constraint" },
  }));
  const repository = createPersonalTaskRepository({ config, fetchImpl: stub.fetchImpl });
  await assert.rejects(
    repository.create(accessToken, { title: "bez klucza" }),
    (error) => error instanceof PostgrestError && error.status === 409,
  );
  assert.equal(stub.calls.length, 1);
});

test("mutate patches the row and returns the new representation", async () => {
  const stub = createFetchStub(() => ({ body: [sampleTaskRow({ version: 2 })] }));
  const repository = createPersonalTaskRepository({ config, fetchImpl: stub.fetchImpl });
  const task = await repository.mutate(accessToken, {
    taskId,
    expectedVersion: 1,
    patch: { title: "Nowy tytuł" },
  });
  assert.equal(task.version, 2);
  const call = stub.calls[0]!;
  assert.equal(call.init.method, "PATCH");
  assert.equal(headers(call.init).prefer, "return=representation");
  assert.deepEqual(JSON.parse(String(call.init.body)), { title: "Nowy tytuł" });
});

test("a stale version reports the current version", async () => {
  const stub = createFetchStub((_url, init) => {
    if (init.method === "PATCH") return { body: [] };
    return { body: [{ version: 7 }] };
  });
  const repository = createPersonalTaskRepository({ config, fetchImpl: stub.fetchImpl });
  await assert.rejects(
    repository.mutate(accessToken, { taskId, expectedVersion: 2, patch: { title: "x" } }),
    (error) => error instanceof TaskVersionConflictError && error.currentVersion === 7,
  );
});

test("a missing or foreign task is not found, never leaked", async () => {
  const stub = createFetchStub((_url, init) => {
    if (init.method === "PATCH") return { body: [] };
    return { body: [] };
  });
  const repository = createPersonalTaskRepository({ config, fetchImpl: stub.fetchImpl });
  await assert.rejects(
    repository.mutate(accessToken, { taskId, expectedVersion: 2, patch: { title: "x" } }),
    (error) => error instanceof TaskNotFoundError && error.message.includes("not found"),
  );
});

test("a PostgREST failure never echoes the caller token", async () => {
  const stub = createFetchStub(() => ({
    status: 500,
    body: { message: "upstream exploded" },
  }));
  const repository = createPersonalTaskRepository({ config, fetchImpl: stub.fetchImpl });
  await assert.rejects(
    repository.list(accessToken, { limit: 25, offset: 0 }),
    (error) =>
      error instanceof PostgrestError &&
      error.status === 500 &&
      !error.message.includes(accessToken),
  );
});

test("archive and reopen send exactly the status patch", async () => {
  const stub = createFetchStub(() => ({ body: [sampleTaskRow({ status: "archived" })] }));
  const service = createTaskService(
    createPersonalTaskRepository({ config, fetchImpl: stub.fetchImpl }),
  );

  await service.manage(accessToken, { action: "archive", taskId, expectedVersion: 3 });
  assert.deepEqual(JSON.parse(String(stub.calls[0]!.init.body)), { status: "archived" });
  assert.equal(params(stub.calls[0]!.url).get("version"), "eq.3");

  await service.manage(accessToken, { action: "reopen", taskId, expectedVersion: 4 });
  assert.deepEqual(JSON.parse(String(stub.calls[1]!.init.body)), { status: "open" });
});

test("invalid task input fails before any network call", async () => {
  const stub = createFetchStub(() => ({ body: [] }));
  const service = createTaskService(
    createPersonalTaskRepository({ config, fetchImpl: stub.fetchImpl }),
  );

  const invalid: Array<() => Promise<unknown>> = [
    () => service.manage(accessToken, { action: "create" }),
    () => service.manage(accessToken, { action: "create", title: "  " }),
    () => service.manage(accessToken, { action: "create", title: "x".repeat(201) }),
    () => service.manage(accessToken, { action: "create", title: "ok", description: "x".repeat(4001) }),
    () => service.manage(accessToken, { action: "create", title: "ok", status: "done" }),
    () => service.manage(accessToken, { action: "create", title: "ok", idempotencyKey: "short" }),
    () => service.manage(accessToken, { action: "create", title: "ok", idempotencyKey: "has space key" }),
    () => service.manage(accessToken, { action: "create", title: "ok", dueAt: "not-a-date" }),
    () => service.manage(accessToken, { action: "update", taskId, expectedVersion: 1 }),
    () => service.manage(accessToken, { action: "update", taskId: "not-a-uuid", expectedVersion: 1, title: "x" }),
    () => service.manage(accessToken, { action: "update", taskId, expectedVersion: 0, title: "x" }),
    () => service.manage(accessToken, { action: "update", taskId, expectedVersion: 1, status: "archived" }),
    () => service.manage(accessToken, { action: "update", taskId, expectedVersion: 1, title: "x", idempotencyKey: "retry-key-3" }),
    () => service.manage(accessToken, { action: "archive", taskId, expectedVersion: 1, title: "x" }),
    () =>
      service.manage(accessToken, {
        action: "delete" as ManageTaskCommand["action"],
        taskId,
        expectedVersion: 1,
      }),
    () => service.list(accessToken, { limit: 0, offset: 0 }),
    () => service.list(accessToken, { limit: 101, offset: 0 }),
    () => service.list(accessToken, { limit: 25, offset: -1 }),
    () => service.list(accessToken, { limit: 25, offset: 0, status: "deleted" }),
  ];

  for (const run of invalid) {
    await assert.rejects(run, InvalidArgumentError);
  }
  assert.equal(stub.calls.length, 0);
});
