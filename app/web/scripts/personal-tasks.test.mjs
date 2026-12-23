import test from "node:test";
import assert from "node:assert/strict";
import {
  IMPORT_LINKS_KEY,
  LOCAL_DRAFT_KEY,
  PANEL_LOGIN_PATH,
  createIdempotencyKey,
  createTaskClient,
  importDraftTask,
  importLinksForOwner,
  localDraftTasks,
  readImportLinks,
  renderTaskRow,
  sessionEntry,
  taskFingerprint,
  undoDraftImport,
} from "../src/personal-tasks.js";
import {
  PRODUCT_SUPABASE_PROJECT_REF,
  SUPABASE_SESSION_KEY,
  readProductSession,
} from "../public/auth/session.js";

const PROJECT_KEY = SUPABASE_SESSION_KEY;

function memoryStorage(entries = {}) {
  const values = new Map(Object.entries(entries));
  return {
    get length() { return values.size; },
    key(index) { return [...values.keys()][index] ?? null; },
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
  };
}

function sessionStorage(token, user, expiresAt = 4102444800) {
  return memoryStorage({
    [PROJECT_KEY]: JSON.stringify({ access_token: token, expires_at: expiresAt, user }),
  });
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function taskServer() {
  const byOwner = new Map();
  const posts = [];
  let gets = 0;
  let nextId = 1;
  const fetchImpl = async (url, init = {}) => {
    const token = String(init.headers?.authorization || "").replace(/^Bearer /, "");
    const owner = token === "token-a" ? "user-a" : token === "token-b" ? "user-b" : "";
    if (!owner) return jsonResponse(401, { error: "unauthorized" });
    const method = init.method || "GET";
    const tasks = byOwner.get(owner) || new Map();
    if (method === "GET") {
      gets += 1;
      const items = [...tasks.values()];
      return jsonResponse(200, { items, count: items.length, limit: 50, offset: 0 });
    }
    if (method === "POST") {
      const body = JSON.parse(init.body);
      posts.push({ owner, body });
      const existing = [...tasks.values()].find((task) => task.idempotency_key === body.idempotencyKey);
      if (existing) return jsonResponse(201, { task: existing });
      const task = {
        id: `00000000-0000-4000-8000-${String(nextId).padStart(12, "0")}`,
        title: body.title,
        description: null,
        status: "open",
        due_at: null,
        version: 1,
        created_at: "2026-12-20T00:00:00Z",
        updated_at: "2026-12-20T00:00:00Z",
        archived_at: null,
        owner_id: owner,
        idempotency_key: body.idempotencyKey,
      };
      nextId += 1;
      tasks.set(task.id, task);
      byOwner.set(owner, tasks);
      return jsonResponse(201, { task });
    }
    if (method === "PATCH") {
      const id = new URL(url).pathname.split("/").pop();
      const task = tasks.get(id);
      if (!task) return jsonResponse(404, { error: "not_found" });
      const body = JSON.parse(init.body);
      if (body.expectedVersion !== task.version) {
        return jsonResponse(409, { error: "version_conflict", current_version: task.version });
      }
      const updated = { ...task, version: task.version + 1 };
      if (body.action === "archive") {
        updated.status = "archived";
        updated.archived_at = "2026-12-20T01:00:00Z";
      } else if (body.action === "reopen") {
        updated.status = "open";
        updated.archived_at = null;
      } else {
        if (body.status) updated.status = body.status;
        if (body.title) updated.title = body.title;
      }
      tasks.set(id, updated);
      return jsonResponse(200, { task: updated });
    }
    return jsonResponse(405, { error: "method_not_allowed" });
  };
  return { fetchImpl, posts, byOwner, gets: () => gets };
}

test("reads only the Product Supabase project session, never Google or another project", () => {
  assert.equal(PRODUCT_SUPABASE_PROJECT_REF, "r2gnunvpkqwmuew1tupbf7lx");
  assert.equal(readProductSession(memoryStorage({ "google-token": JSON.stringify({ access_token: "google" }) })), null);
  assert.equal(readProductSession(memoryStorage({
    "sb-other-project-auth-token": JSON.stringify({ access_token: "other", user: { id: "user-other" } }),
  })), null);
  const storage = memoryStorage({
    "sb-other-project-auth-token": JSON.stringify({ access_token: "other", user: { id: "user-other" } }),
    [PROJECT_KEY]: JSON.stringify({ access_token: "supabase-token", expires_at: 4102444800, user: { id: "user-a", email: "a@example.com" } }),
  });
  const session = readProductSession(storage);
  assert.equal(session.accessToken, "supabase-token");
  assert.equal(session.userId, "user-a");
  assert.equal(session.email, "a@example.com");
  assert.equal(session.storageKey, PROJECT_KEY);
});

test("returns the Product session as expired instead of borrowing another project's live one", () => {
  const storage = memoryStorage({
    [PROJECT_KEY]: JSON.stringify({ access_token: "old", expires_at: 1, user: { id: "old" } }),
    "sb-other-project-auth-token": JSON.stringify({ access_token: "new", expires_at: 4102444800, user: { id: "new" } }),
  });
  const session = readProductSession(storage);
  assert.equal(session.userId, "old");
  assert.equal(session.expired, true);
});

test("two independent users see only their own account tasks", async () => {
  const server = taskServer();
  const clientA = createTaskClient({ fetchImpl: server.fetchImpl, storage: sessionStorage("token-a", { id: "user-a", email: "a@example.com" }) });
  const clientB = createTaskClient({ fetchImpl: server.fetchImpl, storage: sessionStorage("token-b", { id: "user-b", email: "b@example.com" }) });
  await clientA.create({ title: "A task", idempotencyKey: "key-a-0001" });
  await clientB.create({ title: "B task", idempotencyKey: "key-b-0001" });
  assert.deepEqual((await clientA.list()).items.map((task) => task.title), ["A task"]);
  assert.deepEqual((await clientB.list()).items.map((task) => task.title), ["B task"]);
});

test("task DTO never exposes owner or idempotency fields", async () => {
  const server = taskServer();
  const client = createTaskClient({ fetchImpl: server.fetchImpl, storage: sessionStorage("token-a", { id: "user-a" }) });
  const task = await client.create({ title: "Safe DTO", idempotencyKey: "key-safe-1" });
  assert.equal("owner_id" in task, false);
  assert.equal("idempotency_key" in task, false);
});

test("foreign task is not found and unauthorized errors never echo the token", async () => {
  const server = taskServer();
  const clientA = createTaskClient({ fetchImpl: server.fetchImpl, storage: sessionStorage("token-a", { id: "user-a" }) });
  const clientB = createTaskClient({ fetchImpl: server.fetchImpl, storage: sessionStorage("token-b", { id: "user-b" }) });
  const taskA = await clientA.create({ title: "Only A", idempotencyKey: "key-owner-1" });
  await assert.rejects(clientB.update(taskA.id, { title: "hijack", expectedVersion: 1 }), (error) => error.code === "not_found");
  const unauthorized = createTaskClient({
    fetchImpl: async () => jsonResponse(401, { error: "unauthorized" }),
    storage: sessionStorage("secret-token", { id: "user-a" }),
  });
  await assert.rejects(unauthorized.list(), (error) => {
    assert.equal(error.code, "unauthorized");
    assert.equal(error.message.includes("secret-token"), false);
    return true;
  });
});

test("duplicate create reuses one idempotency key and returns one task", async () => {
  const server = taskServer();
  const client = createTaskClient({ fetchImpl: server.fetchImpl, storage: sessionStorage("token-a", { id: "user-a" }) });
  const first = await client.create({ title: "Retry me", idempotencyKey: "key-retry-1" });
  const second = await client.create({ title: "Retry me", idempotencyKey: "key-retry-1" });
  assert.equal(server.posts.length, 2);
  assert.equal(server.posts[0].body.idempotencyKey, server.posts[1].body.idempotencyKey);
  assert.equal(first.id, second.id);
});

test("stale revision reports the server version instead of overwriting", async () => {
  const server = taskServer();
  const client = createTaskClient({ fetchImpl: server.fetchImpl, storage: sessionStorage("token-a", { id: "user-a" }) });
  const task = await client.create({ title: "Versioned", idempotencyKey: "key-version-1" });
  await client.update(task.id, { title: "Fresh", expectedVersion: 1 });
  await assert.rejects(client.update(task.id, { title: "Stale", expectedVersion: 1 }), (error) => {
    assert.equal(error.code, "version_conflict");
    assert.equal(error.currentVersion, 2);
    return true;
  });
  assert.equal((await client.list()).items[0].title, "Fresh");
});

test("refresh reads the persisted server state again", async () => {
  const server = taskServer();
  const client = createTaskClient({ fetchImpl: server.fetchImpl, storage: sessionStorage("token-a", { id: "user-a" }) });
  await client.list();
  await client.list();
  assert.equal(server.gets(), 2);
});

test("API failures are explicit and retryable where safe", async () => {
  const offline = createTaskClient({
    fetchImpl: async () => { throw new Error("offline"); },
    storage: sessionStorage("token-a", { id: "user-a" }),
  });
  await assert.rejects(offline.list(), (error) => error.code === "network_error" && error.retryable === true);
  const upstream = createTaskClient({
    fetchImpl: async () => jsonResponse(502, { error: "upstream_error" }),
    storage: sessionStorage("token-a", { id: "user-a" }),
  });
  await assert.rejects(upstream.list(), (error) => error.code === "upstream_error" && error.retryable === true);
});

test("expired session fails closed before any request", async () => {
  let called = false;
  const client = createTaskClient({
    fetchImpl: async () => { called = true; return jsonResponse(200, { items: [] }); },
    storage: sessionStorage("token-a", { id: "user-a" }, 1),
  });
  await assert.rejects(client.list(), (error) => error.code === "auth_expired");
  assert.equal(called, false);
});

test("draft import is explicit, idempotent and reversible without deleting the draft", async () => {
  const server = taskServer();
  const storage = sessionStorage("token-a", { id: "user-a" });
  storage.setItem(LOCAL_DRAFT_KEY, JSON.stringify({ tasks: [{ people: [], text: "Local draft", status: "Do zrobienia" }] }));
  const client = createTaskClient({ fetchImpl: server.fetchImpl, storage });
  const [draft] = localDraftTasks(storage);
  assert.equal(draft.fingerprint, taskFingerprint(draft.task));
  await importDraftTask({ storage, client, task: draft.task, ownerId: "user-a" });
  await importDraftTask({ storage, client, task: draft.task, ownerId: "user-a" });
  assert.equal(server.posts.length, 1);
  assert.ok(storage.getItem(LOCAL_DRAFT_KEY).includes("Local draft"));
  const link = importLinksForOwner(storage, "user-a")[draft.fingerprint];
  assert.ok(link?.taskId);
  await undoDraftImport({ storage, client, fingerprint: draft.fingerprint, ownerId: "user-a" });
  assert.equal(importLinksForOwner(storage, "user-a")[draft.fingerprint], undefined);
  assert.ok(storage.getItem(LOCAL_DRAFT_KEY).includes("Local draft"));
});

test("import links and undo are owner-scoped across account switches", async () => {
  const server = taskServer();
  const storage = sessionStorage("token-a", { id: "user-a" });
  storage.setItem(LOCAL_DRAFT_KEY, JSON.stringify({ tasks: [{ people: [], text: "Shared browser draft", status: "Do zrobienia" }] }));
  const client = createTaskClient({ fetchImpl: server.fetchImpl, storage });
  const [draft] = localDraftTasks(storage);
  await importDraftTask({ storage, client, task: draft.task, ownerId: "user-a" });

  storage.setItem(PROJECT_KEY, JSON.stringify({ access_token: "token-b", expires_at: 4102444800, user: { id: "user-b" } }));
  assert.deepEqual(importLinksForOwner(storage, "user-b"), {});
  await importDraftTask({ storage, client, task: draft.task, ownerId: "user-b" });
  assert.equal(server.posts.length, 2);
  await undoDraftImport({ storage, client, fingerprint: draft.fingerprint, ownerId: "user-b" });
  assert.ok(importLinksForOwner(storage, "user-a")[draft.fingerprint]);
  assert.equal(importLinksForOwner(storage, "user-b")[draft.fingerprint], undefined);
});

test("undo retries a stale import version and clears a missing task link", async () => {
  const server = taskServer();
  const storage = sessionStorage("token-a", { id: "user-a" });
  storage.setItem(LOCAL_DRAFT_KEY, JSON.stringify({ tasks: [{ people: [], text: "Edited later", status: "Do zrobienia" }] }));
  const client = createTaskClient({ fetchImpl: server.fetchImpl, storage });
  const [draft] = localDraftTasks(storage);
  await importDraftTask({ storage, client, task: draft.task, ownerId: "user-a" });
  const imported = importLinksForOwner(storage, "user-a")[draft.fingerprint];
  await client.update(imported.taskId, { title: "Edited in account", expectedVersion: imported.version });
  await undoDraftImport({ storage, client, fingerprint: draft.fingerprint, ownerId: "user-a" });
  assert.equal(importLinksForOwner(storage, "user-a")[draft.fingerprint], undefined);

  const second = sessionStorage("token-a", { id: "user-a" });
  second.setItem(LOCAL_DRAFT_KEY, JSON.stringify({ tasks: [{ people: [], text: "Deleted in account", status: "Do zrobienia" }] }));
  const secondClient = createTaskClient({ fetchImpl: server.fetchImpl, storage: second });
  const [secondDraft] = localDraftTasks(second);
  await importDraftTask({ storage: second, client: secondClient, task: secondDraft.task, ownerId: "user-a" });
  const goneClient = {
    archive: async () => {
      const error = new Error("not found");
      error.code = "not_found";
      throw error;
    },
  };
  await assert.rejects(
    undoDraftImport({ storage: second, client: goneClient, fingerprint: secondDraft.fingerprint, ownerId: "user-a" }),
    (error) => error.code === "not_found",
  );
  assert.equal(importLinksForOwner(second, "user-a")[secondDraft.fingerprint], undefined);
});

test("the signed-out Product entry routes through the Plasmic panel with an auth fallback", () => {
  assert.equal(PANEL_LOGIN_PATH, "/panel-login/");
  assert.match(sessionEntry(false), /href="\/panel-login\/"/);
  assert.doesNotMatch(sessionEntry(false), /href="\/auth\/"/);
  assert.equal(sessionEntry(true), "");
});

test("task rows escape account content and idempotency keys stay in the API alphabet", () => {
  const html = renderTaskRow({ id: 'x" onmouseover="bad', title: "<img src=x onerror=1>", status: "open", version: 2 });
  assert.equal(html.includes("<img"), false);
  assert.ok(html.includes("&lt;img"));
  assert.equal(html.includes("owner_id"), false);
  const key = createIdempotencyKey("task", 1700000000000, "abc12345");
  assert.match(key, /^[A-Za-z0-9._:-]{8,128}$/);
  assert.ok(IMPORT_LINKS_KEY.length > 0);
});
