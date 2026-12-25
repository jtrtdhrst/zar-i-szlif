import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createAuthenticator } from "../src/auth.ts";
import type { Config } from "../src/config.ts";
import { createApp } from "../src/http.ts";
import { createLogger } from "../src/logger.ts";
import { createSprawnoscRepository } from "../src/supabase.ts";
import { createPersonalTaskRepository, createTaskService } from "../src/tasks.ts";
import { createTeamTaskRepository, createTeamTaskService } from "../src/team-tasks.ts";
import { createTeamService } from "../src/teams.ts";
import {
  createFetchStub,
  isTeamBootstrap,
  TEST_TEAM_ID,
  withTeamBootstrap,
  type StubHandler,
} from "./helpers/postgrest.ts";
import { TEST_SECRET, validToken } from "./helpers/jwt.ts";

const taskId = "a1b2c3d4-0000-4000-8000-000000000001";

const config: Config = {
  port: 8080,
  publicOrigin: "https://mcp.zariszlif.pl",
  productWebOrigin: "https://panel.zariszlif.pl",
  supabaseUrl: "http://api-gw-r2gnunvpkqwmuew1tupbf7lx:8000",
  supabasePublicUrl: "https://supabase-staging.example.test",
  supabasePublicUrlSource: "explicit",
  supabaseAnonKey: "anon-key-for-tests",
  jwtSecret: TEST_SECRET,
  jwtIssuer: undefined,
  jwtLegacyIssuer: undefined,
  jwtLegacyIssuerUntil: undefined,
  jwksUrl: "https://supabase-staging.example.test/auth/v1/.well-known/jwks.json",
  resourceAudience: "https://mcp.zariszlif.pl/mcp",
  oauthClientIds: [],
  environment: "unit-test",
  teamTasksPocEnabled: false,
  logLevel: "debug",
  sourceCommit: "0123456789abcdef0123456789abcdef01234567",
};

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

interface Harness {
  origin: string;
  logs: string[];
  calls: Array<{ url: string; init: RequestInit }>;
}

async function withApp(
  handler: StubHandler,
  run: (harness: Harness) => Promise<void>,
  bootstrap: StubHandler = () => ({ body: JSON.stringify(TEST_TEAM_ID) }),
): Promise<void> {
  const stub = createFetchStub(withTeamBootstrap(handler, bootstrap));
  const logs: string[] = [];
  const app = createApp({
    config,
    logger: createLogger("debug", (line) => logs.push(line)),
    authenticate: createAuthenticator({ secret: TEST_SECRET }),
    repository: createSprawnoscRepository({
      config: { url: config.supabaseUrl, anonKey: config.supabaseAnonKey },
      fetchImpl: stub.fetchImpl,
    }),
    tasks: createTaskService(
      createPersonalTaskRepository({
        config: { url: config.supabaseUrl, anonKey: config.supabaseAnonKey },
        fetchImpl: stub.fetchImpl,
      }),
    ),
    teamTasks: createTeamTaskService(
      createTeamTaskRepository({
        config: { url: config.supabaseUrl, anonKey: config.supabaseAnonKey },
        fetchImpl: stub.fetchImpl,
      }),
    ),
    teams: createTeamService({
      config: { url: config.supabaseUrl, anonKey: config.supabaseAnonKey },
      fetchImpl: stub.fetchImpl,
    }),
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  const { port } = app.address() as AddressInfo;
  try {
    await run({ origin: `http://127.0.0.1:${port}`, logs, calls: stub.calls });
  } finally {
    await new Promise<void>((resolve) => app.close(() => resolve()));
  }
}

function authHeaders(token = validToken()): Record<string, string> {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

function mcpPost(origin: string, body: unknown, token?: string): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  return fetch(`${origin}/mcp`, { method: "POST", headers, body: JSON.stringify(body) });
}

const initializeBody = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "product-host-task-test", version: "0.2.0" },
  },
};

test("the task API rejects a request without a Supabase token", async () => {
  await withApp(
    () => ({ body: [] }),
    async ({ origin, calls }) => {
      const response = await fetch(`${origin}/api/tasks`);
      assert.equal(response.status, 401);
      assert.match(response.headers.get("www-authenticate") ?? "", /resource_metadata=/);
      assert.equal(calls.length, 0);
    },
  );
});

test("the Product Web preflight is answered without a token", async () => {
  await withApp(
    () => ({ body: [] }),
    async ({ origin, calls }) => {
      const response = await fetch(`${origin}/api/tasks/${taskId}`, {
        method: "OPTIONS",
        headers: {
          origin: "https://panel.zariszlif.pl",
          "access-control-request-method": "PATCH",
          // Exactly what the Product Web task client sends, plus the cache
          // headers a browser may add for `cache: "no-store"`.
          "access-control-request-headers":
            "authorization, content-type, cache-control, pragma",
        },
      });
      assert.equal(response.status, 204);
      assert.equal(
        response.headers.get("access-control-allow-origin"),
        "https://panel.zariszlif.pl",
        "the exact origin is echoed, never a wildcard",
      );
      assert.match(response.headers.get("access-control-allow-methods") ?? "", /GET.*POST.*PATCH/);
      for (const header of ["authorization", "content-type", "cache-control", "pragma"]) {
        assert.match(response.headers.get("access-control-allow-headers") ?? "", new RegExp(header), header);
      }
      assert.equal(response.headers.get("access-control-allow-credentials"), null);
      assert.equal(response.headers.get("www-authenticate"), null, "a preflight carries no auth challenge");
      assert.match(response.headers.get("vary") ?? "", /Origin/);
      assert.equal(calls.length, 0);
    },
  );
});

test("the allowed origin gets CORS headers on success and on error responses", async () => {
  await withApp(
    () => ({ body: [sampleTaskRow()], headers: { "content-range": "0-0/1" } }),
    async ({ origin }) => {
      const ok = await fetch(`${origin}/api/tasks`, {
        headers: { origin: "https://panel.zariszlif.pl", ...authHeaders() },
      });
      assert.equal(ok.status, 200);
      assert.equal(ok.headers.get("access-control-allow-origin"), "https://panel.zariszlif.pl");

      // The browser must be able to read the 401 (and its challenge), so the
      // header is present before authentication runs.
      const unauthorized = await fetch(`${origin}/api/tasks`, {
        headers: { origin: "https://panel.zariszlif.pl" },
      });
      assert.equal(unauthorized.status, 401);
      assert.equal(unauthorized.headers.get("access-control-allow-origin"), "https://panel.zariszlif.pl");
      assert.match(unauthorized.headers.get("www-authenticate") ?? "", /resource_metadata=/);
    },
  );
});

test("a foreign origin is denied on the task API without reaching the data path", async () => {
  await withApp(
    () => ({ body: [sampleTaskRow()] }),
    async ({ origin, calls }) => {
      const preflight = await fetch(`${origin}/api/tasks`, {
        method: "OPTIONS",
        headers: {
          origin: "https://evil.example",
          "access-control-request-method": "POST",
          "access-control-request-headers": "authorization, content-type",
        },
      });
      assert.equal(preflight.status, 403);
      assert.equal(preflight.headers.get("access-control-allow-origin"), null);

      const actual = await fetch(`${origin}/api/tasks`, {
        headers: { origin: "https://evil.example", ...authHeaders() },
      });
      assert.equal(actual.status, 403);
      assert.equal(actual.headers.get("access-control-allow-origin"), null);
      assert.deepEqual(await actual.json(), { error: "origin_not_allowed" });
      assert.equal(calls.length, 0, "a denied origin never reaches PostgREST");
    },
  );
});

test("origins are only consulted for the task API, not for other routes", async () => {
  await withApp(
    () => ({ body: [] }),
    async ({ origin }) => {
      const health = await fetch(`${origin}/health`, { headers: { origin: "https://evil.example" } });
      assert.equal(health.status, 200);
      assert.equal(health.headers.get("access-control-allow-origin"), null);
    },
  );
});

test("GET /api/tasks returns only the safe DTO and the exact count", async () => {
  await withApp(
    () => ({ body: [sampleTaskRow()], headers: { "content-range": "0-0/1" } }),
    async ({ origin, calls }) => {
      const response = await fetch(`${origin}/api/tasks`, { headers: authHeaders() });
      assert.equal(response.status, 200);
      const json = (await response.json()) as {
        items: Array<Record<string, unknown>>;
        count: number;
        limit: number;
        offset: number;
      };
      assert.equal(json.count, 1);
      assert.equal(json.limit, 25);
      assert.equal(json.offset, 0);
      assert.equal(json.items.length, 1);
      assert.equal("owner_id" in json.items[0]!, false);
      assert.equal("idempotency_key" in json.items[0]!, false);
      assert.equal(
        new URL(calls.find((call) => !isTeamBootstrap(call.url))!.url).pathname,
        "/rest/v1/personal_tasks",
      );
    },
  );
});

test("POST /api/tasks creates a task without ever sending an owner", async () => {
  await withApp(
    () => ({ body: [sampleTaskRow()] }),
    async ({ origin, calls, logs }) => {
      const token = validToken();
      const response = await fetch(`${origin}/api/tasks`, {
        method: "POST",
        headers: authHeaders(token),
        body: JSON.stringify({ title: "Kupić latarkę" }),
      });
      assert.equal(response.status, 201);
      const json = (await response.json()) as { task: Record<string, unknown> };
      assert.equal(json.task.id, taskId);
      assert.equal("owner_id" in json.task, false);

      const sent = JSON.parse(
        String(calls.find((call) => !isTeamBootstrap(call.url))!.init.body),
      ) as Record<string, unknown>;
      assert.deepEqual(sent, { title: "Kupić latarkę" });
      assert.equal("owner_id" in sent, false);

      const logText = logs.join("\n");
      assert.equal(logText.includes("Kupić latarkę"), false);
      assert.equal(logText.includes(token), false);
    },
  );
});

test("PATCH reports a version conflict with the current version", async () => {
  await withApp(
    (_url, init) => (init.method === "PATCH" ? { body: [] } : { body: [{ version: 5 }] }),
    async ({ origin }) => {
      const response = await fetch(`${origin}/api/tasks/${taskId}`, {
        method: "PATCH",
        headers: authHeaders(),
        body: JSON.stringify({ expectedVersion: 2, title: "Nowy tytuł" }),
      });
      assert.equal(response.status, 409);
      assert.deepEqual(await response.json(), {
        error: "version_conflict",
        current_version: 5,
      });
    },
  );
});

test("PATCH on a missing or foreign task is a plain 404", async () => {
  await withApp(
    () => ({ body: [] }),
    async ({ origin }) => {
      const response = await fetch(`${origin}/api/tasks/${taskId}`, {
        method: "PATCH",
        headers: authHeaders(),
        body: JSON.stringify({ expectedVersion: 2, title: "Nowy tytuł" }),
      });
      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), { error: "not_found" });
    },
  );
});

test("PATCH with no change fields is rejected before the network", async () => {
  await withApp(
    () => ({ body: [] }),
    async ({ origin, calls }) => {
      const response = await fetch(`${origin}/api/tasks/${taskId}`, {
        method: "PATCH",
        headers: authHeaders(),
        body: JSON.stringify({ expectedVersion: 1 }),
      });
      assert.equal(response.status, 400);
      const json = (await response.json()) as { error: string };
      assert.equal(json.error, "invalid_request");
      assert.equal(calls.filter((call) => !isTeamBootstrap(call.url)).length, 0);
    },
  );
});

test("MCP advertises truthful annotations for the task tools", async () => {
  await withApp(
    () => ({ body: [] }),
    async ({ origin }) => {
      const token = validToken();
      await mcpPost(origin, initializeBody, token);
      const response = await mcpPost(
        origin,
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        token,
      );
      const json = (await response.json()) as {
        result?: {
          tools?: Array<{
            name: string;
            annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
          }>;
        };
      };
      const tools = json.result?.tools ?? [];
      const list = tools.find((tool) => tool.name === "list_tasks");
      const manage = tools.find((tool) => tool.name === "manage_task");
      assert.equal(list?.annotations?.readOnlyHint, true);
      assert.equal(manage?.annotations?.readOnlyHint, false);
      assert.equal(manage?.annotations?.destructiveHint, true);
      assert.ok(tools.some((tool) => tool.name === "list_sprawnosci"));
      assert.ok(tools.some((tool) => tool.name === "get_sprawnosc"));
    },
  );
});

test("MCP manage_task creates through the same owner-scoped service", async () => {
  await withApp(
    () => ({ body: [sampleTaskRow()] }),
    async ({ origin, calls }) => {
      const token = validToken();
      await mcpPost(origin, initializeBody, token);
      const response = await mcpPost(
        origin,
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "manage_task",
            arguments: { action: "create", title: "Kupić latarkę" },
          },
        },
        token,
      );
      assert.equal(response.status, 200);
      const json = (await response.json()) as {
        result?: { isError?: boolean; content?: Array<{ text: string }> };
      };
      assert.equal(json.result?.isError, undefined);
      const payload = JSON.parse(json.result?.content?.[0]?.text ?? "{}") as {
        environment: string;
        task: { id: string };
      };
      assert.equal(payload.environment, "unit-test");
      assert.equal(payload.task.id, taskId);
      assert.equal(
        new URL(calls.find((call) => !isTeamBootstrap(call.url))!.url).pathname,
        "/rest/v1/personal_tasks",
      );
    },
  );
});

test("the task API enrolls on first use without the team panel, before the task query", async () => {
  await withApp(
    () => ({ body: [sampleTaskRow()], headers: { "content-range": "0-0/1" } }),
    async ({ origin, calls }) => {
      const response = await fetch(`${origin}/api/tasks`, { headers: authHeaders() });
      assert.equal(response.status, 200);
      assert.deepEqual(
        calls.map((call) => (isTeamBootstrap(call.url) ? "team" : new URL(call.url).pathname)),
        ["team", "/rest/v1/personal_tasks"],
      );
    },
  );
});

test("an unenrollable task identity is refused before the task query", async () => {
  await withApp(
    () => ({ body: [sampleTaskRow()], headers: { "content-range": "0-0/1" } }),
    async ({ origin, calls }) => {
      const response = await fetch(`${origin}/api/tasks`, { headers: authHeaders() });
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), {
        error: "team_enrollment_required",
        error_description: "a confirmed email identity is required to join a team",
      });
      assert.equal(calls.filter((call) => !isTeamBootstrap(call.url)).length, 0);
    },
    () => ({ status: 400, body: { code: "22023", message: "email required" } }),
  );
});
