import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createAuthenticator } from "../src/auth.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { createApp } from "../src/http.ts";
import { createLogger } from "../src/logger.ts";
import { createSprawnoscRepository } from "../src/supabase.ts";
import { createPersonalTaskRepository, createTaskService } from "../src/tasks.ts";
import { createTeamTaskRepository, createTeamTaskService } from "../src/team-tasks.ts";
import { createTeamService } from "../src/teams.ts";
import type { GoogleIntegrationService } from "../src/google-integrations.ts";
import type { MauticContactsService } from "../src/mautic-contacts.ts";
import {
  createFetchStub,
  isTeamBootstrap,
  sampleRow,
  TEST_TEAM_ID,
  withTeamBootstrap,
  type StubHandler,
  type StubReply,
} from "./helpers/postgrest.ts";
import { TEST_SECRET, TEST_USER_ID, signToken, validClaims, validToken } from "./helpers/jwt.ts";

const TEST_COMMIT = "0123456789abcdef0123456789abcdef01234567";

const config: Config = {
  port: 8080,
  publicOrigin: "https://mcp.zariszlif.pl",
  productWebOrigin: "https://panel.zariszlif.pl",
  // Deliberately different from the public origin: self-hosted Supabase serves
  // PostgREST on an internal Docker alias that no MCP client can resolve.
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
  oauthClientIds: ["approved-oauth-client"],
  environment: "unit-test",
  teamTasksPocEnabled: false,
  logLevel: "debug",
  sourceCommit: TEST_COMMIT,
};

interface Harness {
  origin: string;
  logs: string[];
  calls: Array<{ url: string; init: RequestInit }>;
}

async function withApp(
  handler: StubHandler,
  run: (harness: Harness) => Promise<void>,
  configOverrides: Partial<Config> = {},
  bootstrap: StubHandler = () => ({ body: JSON.stringify(TEST_TEAM_ID) }),
  googleIntegration?: GoogleIntegrationService,
  mauticContacts?: MauticContactsService,
): Promise<void> {
  const stub = createFetchStub(withTeamBootstrap(handler, bootstrap));
  const logs: string[] = [];
  const appConfig: Config = { ...config, ...configOverrides };
  const app = createApp({
    config: appConfig,
    logger: createLogger("debug", (line) => logs.push(line)),
    authenticate: createAuthenticator({
      secret: TEST_SECRET,
      oauth: {
        resourceAudience: appConfig.resourceAudience,
        approvedClientIds: appConfig.oauthClientIds,
      },
    }),
    repository: createSprawnoscRepository({
      config: { url: appConfig.supabaseUrl, anonKey: appConfig.supabaseAnonKey },
      fetchImpl: stub.fetchImpl,
    }),
    tasks: createTaskService(
      createPersonalTaskRepository({
        config: { url: appConfig.supabaseUrl, anonKey: appConfig.supabaseAnonKey },
        fetchImpl: stub.fetchImpl,
      }),
    ),
    teamTasks: createTeamTaskService(
      createTeamTaskRepository({
        config: { url: appConfig.supabaseUrl, anonKey: appConfig.supabaseAnonKey },
        fetchImpl: stub.fetchImpl,
      }),
    ),
    teams: createTeamService({
      config: { url: appConfig.supabaseUrl, anonKey: appConfig.supabaseAnonKey },
      fetchImpl: stub.fetchImpl,
    }),
    googleIntegration,
    mauticContacts,
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  const { port } = app.address() as AddressInfo;
  try {
    await run({ origin: `http://127.0.0.1:${port}`, logs, calls: stub.calls });
  } finally {
    await new Promise<void>((resolve) => app.close(() => resolve()));
  }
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
    clientInfo: { name: "product-host-contract-test", version: "0.2.0" },
  },
};

test("a valid Supabase token can initialize, list tools and read the catalog", async () => {
  await withApp(
    () => ({ body: [sampleRow()], headers: { "content-range": "0-0/1" } }),
    async ({ origin, calls }) => {
      const token = validToken();

      const initialize = await mcpPost(origin, initializeBody, token);
      assert.equal(initialize.status, 200);
      const initializeJson = (await initialize.json()) as {
        result?: { serverInfo?: { name?: string; version?: string } };
      };
      assert.equal(initializeJson.result?.serverInfo?.name, "zar-i-szlif-product-host-mcp");

      const toolsResponse = await mcpPost(origin, { jsonrpc: "2.0", id: 2, method: "tools/list" }, token);
      assert.equal(toolsResponse.status, 200);
      const toolsJson = (await toolsResponse.json()) as { result?: { tools?: Array<{ name: string }> } };
      assert.deepEqual(
        toolsJson.result?.tools?.map((tool) => tool.name).sort(),
        [
          "get_sprawnosc",
          "google_integration_status",
          "list_sprawnosci",
          "list_tasks",
          "manage_task",
          "manage_team_invitation",
          "team_overview",
        ],
      );

      const callResponse = await mcpPost(
        origin,
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "list_sprawnosci", arguments: { query: "ogień", limit: 3, offset: 0 } },
        },
        token,
      );
      assert.equal(callResponse.status, 200);
      const callJson = (await callResponse.json()) as {
        result?: { isError?: boolean; content?: Array<{ type: string; text: string }> };
      };
      assert.equal(callJson.result?.isError, undefined);
      const payload = JSON.parse(callJson.result?.content?.[0]?.text ?? "{}") as {
        items: Array<{ tytul: string }>;
        count: number;
        limit: number;
        offset: number;
      };
      assert.equal(payload.count, 1);
      assert.equal(payload.limit, 3);
      assert.equal(payload.offset, 0);
      assert.equal(payload.items[0]?.tytul, "Rozpalanie ognia");

      const dataCalls = calls.filter((call) => !isTeamBootstrap(call.url));
      assert.equal(dataCalls.length, 1);
      const forwarded = dataCalls[0];
      assert.ok(forwarded);
      assert.equal((forwarded.init.headers as Record<string, string>).authorization, `Bearer ${token}`);
      assert.match(forwarded.url, /tytul\.ilike\.\*ogie%C5%84\*/);
      assert.match(forwarded.url, /limit=3/);
    },
  );
});

test("test-only MCP tools cover the team activity and assigned-task lifecycle", async () => {
  const activityId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const taskId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const assigneeId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  let status = "open";
  let version = 1;
  let archivedAt: string | null = null;
  await withApp(
    (url, init) => {
      if (url.endsWith("/rpc/product_team_activity_create")) {
        return { body: JSON.stringify(activityId) };
      }
      if (url.endsWith("/rpc/product_team_task_create")) {
        return { body: JSON.stringify(taskId) };
      }
      if (url.endsWith("/rpc/product_team_task_mutate")) {
        const command = JSON.parse(String(init.body)) as { p_action: string; p_status: string | null };
        status =
          command.p_action === "complete"
            ? "done"
            : command.p_action === "archive"
              ? "archived"
              : command.p_status ?? status;
        archivedAt = status === "archived" ? "2026-12-25T10:00:00Z" : null;
        version += 1;
        return { body: JSON.stringify(taskId) };
      }
      if (url.includes("/product_team_activities?")) {
        return {
          body: [{
            id: activityId,
            title: "Nocna gra",
            description: null,
            created_at: "2026-12-25T10:00:00Z",
            updated_at: "2026-12-25T10:00:00Z",
            team_id: TEST_TEAM_ID,
            created_by: TEST_USER_ID,
          }],
        };
      }
      if (url.includes("/product_team_tasks?")) {
        return {
          body: [{
            id: taskId,
            activity_id: activityId,
            title: "Zabierz latarkę",
            description: null,
            status,
            due_at: null,
            version,
            created_at: "2026-12-25T10:00:00Z",
            updated_at: "2026-12-25T10:00:00Z",
            archived_at: archivedAt,
            assignee_id: assigneeId,
            created_by: TEST_USER_ID,
            idempotency_key: "create-task-01",
          }],
          headers: { "content-range": "0-0/1" },
        };
      }
      throw new Error(`unexpected PostgREST request: ${url}`);
    },
    async ({ origin, calls }) => {
      const token = validToken();
      const list = await mcpPost(origin, { jsonrpc: "2.0", id: 2, method: "tools/list" }, token);
      const listed = (await list.json()) as {
        result?: { tools?: Array<{ name: string; inputSchema?: unknown }> };
      };
      assert.equal(list.status, 200);
      assert.deepEqual(
        listed.result?.tools?.map((tool) => tool.name).sort(),
        [
          "create_team_activity",
          "create_team_task",
          "get_sprawnosc",
          "get_team_activity",
          "get_team_task",
          "google_integration_status",
          "list_sprawnosci",
          "list_tasks",
          "list_team_tasks",
          "manage_task",
          "manage_team_invitation",
          "manage_team_task",
          "team_overview",
        ],
      );
      const teamSchemas = JSON.stringify(
        listed.result?.tools?.filter((tool) => tool.name.includes("team_")),
      );
      assert.doesNotMatch(teamSchemas, /team_id|user_id|actor_id|created_by/);

      type TeamToolPayload = {
        activity?: { id: string };
        task?: { id: string; status: string; version: number };
        count?: number;
        items?: Array<{ id: string }>;
      };
      async function callTool(
        name: string,
        args: Record<string, unknown>,
      ): Promise<TeamToolPayload> {
        const response = await mcpPost(
          origin,
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name, arguments: args },
          },
          token,
        );
        assert.equal(response.status, 200, name);
        const body = (await response.json()) as {
          result?: { isError?: boolean; content?: Array<{ text: string }> };
        };
        assert.equal(body.result?.isError, undefined, name);
        return JSON.parse(body.result?.content?.[0]?.text ?? "{}") as TeamToolPayload;
      }

      assert.equal(
        (await callTool("create_team_activity", { title: "Nocna gra" })).activity?.id,
        activityId,
      );
      assert.equal(
        (await callTool("get_team_activity", { activity_id: activityId })).activity?.id,
        activityId,
      );
      assert.equal(
        (await callTool("create_team_task", {
          activity_id: activityId,
          assignee_id: assigneeId,
          title: "Zabierz latarkę",
          idempotency_key: "create-task-01",
        })).task?.id,
        taskId,
      );
      const listedTasks = await callTool("list_team_tasks", {});
      assert.equal(listedTasks.count, 1);
      assert.equal(listedTasks.items?.[0]?.id, taskId);
      assert.equal((await callTool("get_team_task", { task_id: taskId })).task?.version, 1);

      const update = await callTool("manage_team_task", {
        action: "update",
        task_id: taskId,
        expected_version: 1,
        status: "in_progress",
      });
      assert.equal(update.task?.status, "in_progress");
      assert.equal(update.task?.version, 2);
      const complete = await callTool("manage_team_task", {
        action: "complete",
        task_id: taskId,
        expected_version: 2,
      });
      assert.equal(complete.task?.status, "done");
      assert.equal(complete.task?.version, 3);
      const archive = await callTool("manage_team_task", {
        action: "archive",
        task_id: taskId,
        expected_version: 3,
      });
      assert.equal(archive.task?.status, "archived");
      assert.equal(archive.task?.version, 4);

      const dataCalls = calls.filter(
        (call) => !isTeamBootstrap(call.url),
      );
      assert.equal(dataCalls.length, 13);
      for (const call of dataCalls) {
        assert.equal(
          (call.init.headers as Record<string, string>).authorization,
          `Bearer ${token}`,
        );
        assert.equal(
          (call.init.headers as Record<string, string>).apikey,
          config.supabaseAnonKey,
        );
      }
      const createCall = dataCalls.find((call) =>
        call.url.endsWith("/rpc/product_team_task_create"),
      );
      assert.ok(createCall);
      assert.deepEqual(JSON.parse(String(createCall.init.body)), {
        p_activity_id: activityId,
        p_assignee_id: assigneeId,
        p_title: "Zabierz latarkę",
        p_description: null,
        p_due_at: null,
        p_idempotency_key: "create-task-01",
      });
    },
    { teamTasksPocEnabled: true, environment: "test" },
  );
});

test("team MCP reads and invitation writes stay scoped to the caller token", async () => {
  const invitationId = "55555555-5555-4555-8555-555555555555";
  const resultId = "66666666-6666-4666-8666-666666666666";
  await withApp(
    (url, init) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/product_teams")) {
        return { body: [{ id: TEST_TEAM_ID, name: "My team", retired_at: null, email: "must not escape" }] };
      }
      if (parsed.pathname.endsWith("/product_team_memberships")) {
        return { body: [{ user_id: TEST_USER_ID, role: "druzynowy", joined_at: "2026-12-25", left_at: null }] };
      }
      if (parsed.pathname.endsWith("/product_team_invitations")) {
        return {
          body: [{
            id: invitationId,
            invitee_id: "77777777-7777-4777-8777-777777777777",
            created_at: "2026-12-25",
            expires_at: "2027-01-08",
            accepted_at: null,
            revoked_at: null,
            invitee_email: "must not escape",
          }],
        };
      }
      if (parsed.pathname.endsWith("/product_team_invite")) {
        assert.deepEqual(JSON.parse(String(init.body)), { p_email: "member@example.com" });
        return { body: JSON.stringify(resultId) };
      }
      return { status: 404, body: { message: "unexpected request" } };
    },
    async ({ origin, calls }) => {
      const token = validToken();
      const overviewResponse = await mcpPost(
        origin,
        {
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: { name: "team_overview", arguments: {} },
        },
        token,
      );
      const overviewJson = (await overviewResponse.json()) as {
        result?: { content?: Array<{ text: string }> };
      };
      const overview = JSON.parse(overviewJson.result?.content?.[0]?.text ?? "{}") as {
        teams: Array<{ id: string }>;
        members: Array<{ user_id: string }>;
        invitations: Array<{ id: string }>;
      };
      assert.equal(overview.teams[0]?.id, TEST_TEAM_ID);
      assert.equal(overview.members[0]?.user_id, TEST_USER_ID);
      assert.equal(overview.invitations[0]?.id, invitationId);
      assert.equal(JSON.stringify(overview).includes("must not escape"), false);

      const inviteResponse = await mcpPost(
        origin,
        {
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: {
            name: "manage_team_invitation",
            arguments: { action: "invite", email: "member@example.com" },
          },
        },
        token,
      );
      const inviteJson = (await inviteResponse.json()) as {
        result?: { content?: Array<{ text: string }> };
      };
      assert.equal(
        (JSON.parse(inviteJson.result?.content?.[0]?.text ?? "{}") as { invitation_id: string }).invitation_id,
        resultId,
      );
      const dataCalls = calls.filter((call) => !isTeamBootstrap(call.url));
      assert.equal(dataCalls.length, 4);
      for (const call of dataCalls) {
        assert.equal((call.init.headers as Record<string, string>).authorization, `Bearer ${token}`);
      }
    },
  );
});

test("Google MCP tools are opt-in and bind writes to the verified Product user", async () => {
  const calls: Array<{ method: string; ownerId?: string; input?: unknown }> = [];
  const service = {
    configured: true,
    status: async () => ({
      configured: true,
      connected: true,
      status: "connected" as const,
      googleEmail: "qa@example.test",
      timeZone: "Europe/Warsaw",
      calendarReady: true,
      taskListReady: true,
    }),
    createCalendarEvent: async (_token: string, ownerId: string, input: unknown) => {
      calls.push({ method: "calendar", ownerId, input });
      return { event: { provider: "google_calendar", id: "event-1" }, replayed: false };
    },
    createTask: async (_token: string, ownerId: string, input: unknown) => {
      calls.push({ method: "task", ownerId, input });
      return { task: { provider: "google_tasks", id: "task-1" }, replayed: false };
    },
  } as unknown as GoogleIntegrationService;

  await withApp(
    () => ({ body: [] }),
    async ({ origin }) => {
      const token = validToken();
      const list = await mcpPost(origin, { jsonrpc: "2.0", id: 20, method: "tools/list" }, token);
      const listJson = (await list.json()) as { result?: { tools?: Array<{ name: string }> } };
      assert.ok(listJson.result?.tools?.some((tool) => tool.name === "create_calendar_event"));
      assert.ok(listJson.result?.tools?.some((tool) => tool.name === "create_google_task"));

      const event = await mcpPost(
        origin,
        {
          jsonrpc: "2.0",
          id: 21,
          method: "tools/call",
          params: {
            name: "create_calendar_event",
            arguments: {
              title: "Synthetic event",
              start: "2027-01-01T10:00:00+01:00",
              end: "2027-01-01T11:00:00+01:00",
              idempotency_key: "synthetic-event-1",
              owner_id: "attacker-selected-user",
            },
          },
        },
        token,
      );
      assert.equal(event.status, 200);
      assert.equal(calls[0]?.ownerId, TEST_USER_ID);
      assert.deepEqual(calls[0]?.input, {
        title: "Synthetic event",
        description: undefined,
        location: undefined,
        start: "2027-01-01T10:00:00+01:00",
        end: "2027-01-01T11:00:00+01:00",
        timeZone: undefined,
        idempotencyKey: "synthetic-event-1",
      });

      const task = await mcpPost(
        origin,
        {
          jsonrpc: "2.0",
          id: 23,
          method: "tools/call",
          params: {
            name: "create_google_task",
            arguments: {
              title: "Synthetic task",
              idempotency_key: "synthetic-task-1",
              owner_id: "attacker-selected-user",
            },
          },
        },
        token,
      );
      assert.equal(task.status, 200);
      assert.equal(calls[1]?.ownerId, TEST_USER_ID);
      assert.deepEqual(calls[1]?.input, {
        title: "Synthetic task",
        notes: undefined,
        due: undefined,
        idempotencyKey: "synthetic-task-1",
      });
    },
    {},
    undefined,
    service,
  );

  await withApp(
    () => ({ body: [] }),
    async ({ origin }) => {
      const token = validToken();
      const response = await mcpPost(origin, { jsonrpc: "2.0", id: 22, method: "tools/list" }, token);
      const body = (await response.json()) as { result?: { tools?: Array<{ name: string }> } };
      assert.equal(body.result?.tools?.some((tool) => tool.name === "create_calendar_event"), false);
      const status = await mcpPost(
        origin,
        {
          jsonrpc: "2.0",
          id: 24,
          method: "tools/call",
          params: { name: "google_integration_status", arguments: {} },
        },
        token,
      );
      const statusBody = (await status.json()) as { result?: { content?: Array<{ text: string }> } };
      const statusPayload = JSON.parse(statusBody.result?.content?.[0]?.text ?? "{}") as {
        configured: boolean;
        status: string;
      };
      assert.equal(statusPayload.configured, false);
      assert.equal(statusPayload.status, "unavailable");
    },
  );
});

test("get_sprawnosc returns a tool error when the record is absent", async () => {
  await withApp(
    () => ({ body: [] }),
    async ({ origin }) => {
      const response = await mcpPost(
        origin,
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "get_sprawnosc", arguments: { id: "00000000-0000-4000-8000-000000000000" } },
        },
        validToken(),
      );
      const json = (await response.json()) as {
        result?: { isError?: boolean; content?: Array<{ text: string }> };
      };
      assert.equal(json.result?.isError, true);
      assert.match(json.result?.content?.[0]?.text ?? "", /not found/);
    },
  );
});

test("list_sprawnosci returns the exact total and fails closed without one", async () => {
  await withApp(
    () => ({
      body: [sampleRow(), sampleRow({ id: "second-row" })],
      headers: { "content-range": "0-1/300" },
    }),
    async ({ origin, calls }) => {
      const response = await mcpPost(
        origin,
        {
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: { name: "list_sprawnosci", arguments: { limit: 2 } },
        },
        validToken(),
      );
      const json = (await response.json()) as {
        result?: { isError?: boolean; content?: Array<{ text: string }> };
      };
      assert.equal(json.result?.isError, undefined);
      const payload = JSON.parse(json.result?.content?.[0]?.text ?? "{}") as {
        items: unknown[];
        count: number;
        limit: number;
        offset: number;
      };
      assert.equal(payload.count, 300, "count must be the total matching rows");
      assert.equal(payload.items.length, 2, "items must stay a single page");
      assert.equal(payload.limit, 2);
      assert.equal(payload.offset, 0);
      const dataCalls = calls.filter((call) => !isTeamBootstrap(call.url));
      assert.equal(
        (dataCalls[0]?.init.headers as Record<string, string>).prefer,
        "count=exact",
        "the total only exists if the preference is sent",
      );
    },
  );

  // No usable total ⇒ a tool error, never a page length dressed up as a count.
  await withApp(
    () => ({ body: [sampleRow()] }),
    async ({ origin }) => {
      const response = await mcpPost(
        origin,
        {
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: { name: "list_sprawnosci", arguments: { limit: 2 } },
        },
        validToken(),
      );
      const json = (await response.json()) as {
        result?: { isError?: boolean; content?: Array<{ text: string }> };
      };
      assert.equal(json.result?.isError, true);
      assert.match(json.result?.content?.[0]?.text ?? "", /Content-Range|total row count/);
    },
  );
});

test("list_sprawnosci maps an offset past the last row to an empty page with the total", async () => {
  await withApp(
    () => ({
      status: 416,
      body: { code: "PGRST103", message: "Requested range not satisfiable" },
      headers: { "content-range": "*/300" },
    }),
    async ({ origin }) => {
      const response = await mcpPost(
        origin,
        {
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: { name: "list_sprawnosci", arguments: { limit: 2, offset: 500 } },
        },
        validToken(),
      );
      const json = (await response.json()) as {
        result?: { isError?: boolean; content?: Array<{ text: string }> };
      };
      assert.equal(json.result?.isError, undefined, "a 416 with a total is not a tool error");
      const payload = JSON.parse(json.result?.content?.[0]?.text ?? "{}") as {
        items: unknown[];
        count: number;
        limit: number;
        offset: number;
      };
      assert.deepEqual(payload.items, []);
      assert.equal(payload.count, 300);
      assert.equal(payload.limit, 2);
      assert.equal(payload.offset, 500);
    },
  );

  // The same 416 without a total is still an error at the MCP surface.
  await withApp(
    () => ({
      status: 416,
      body: { code: "PGRST103", message: "Requested range not satisfiable" },
    }),
    async ({ origin }) => {
      const response = await mcpPost(
        origin,
        {
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: { name: "list_sprawnosci", arguments: { limit: 2, offset: 500 } },
        },
        validToken(),
      );
      const json = (await response.json()) as {
        result?: { isError?: boolean; content?: Array<{ text: string }> };
      };
      assert.equal(json.result?.isError, true);
      assert.match(json.result?.content?.[0]?.text ?? "", /416/);
    },
  );
});

test("a PostgREST failure becomes a tool error, not a crash or a token leak", async () => {
  await withApp(
    () => ({ status: 500, body: { message: "internal database error" } }),
    async ({ origin }) => {
      const token = validToken();
      const response = await mcpPost(
        origin,
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "list_sprawnosci", arguments: {} },
        },
        token,
      );
      const json = (await response.json()) as {
        result?: { isError?: boolean; content?: Array<{ text: string }> };
      };
      assert.equal(json.result?.isError, true);
      const text = json.result?.content?.[0]?.text ?? "";
      assert.match(text, /500/);
      assert.equal(text.includes(token), false);
    },
  );
});

test("missing token is rejected with an RFC 9728 challenge and no upstream call", async () => {
  await withApp(
    () => ({ body: [] }),
    async ({ origin, calls }) => {
      const response = await mcpPost(origin, initializeBody);
      assert.equal(response.status, 401);
      assert.equal(
        response.headers.get("www-authenticate"),
        'Bearer resource_metadata="https://mcp.zariszlif.pl/.well-known/oauth-protected-resource"',
      );
      const json = (await response.json()) as { error?: string };
      assert.equal(json.error, "invalid_token");
      assert.equal(calls.length, 0);
    },
  );
});

test("expired, forged, wrong-audience and alg:none tokens are all rejected", async () => {
  await withApp(
    () => ({ body: [] }),
    async ({ origin, calls, logs }) => {
      const now = Math.floor(Date.now() / 1000);
      const tokens = {
        expired: signToken(validClaims({ iat: now - 7200, exp: now - 10 })),
        forged: signToken(validClaims(), { secret: "not-the-deployment-secret" }),
        wrongAudience: signToken(validClaims({ aud: "anon" })),
        algNone: `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${Buffer.from(
          JSON.stringify(validClaims()),
        ).toString("base64url")}.`,
      };

      for (const [name, token] of Object.entries(tokens)) {
        const response = await mcpPost(origin, initializeBody, token);
        assert.equal(response.status, 401, `${name} token must be rejected`);
        assert.ok(response.headers.get("www-authenticate")?.includes("resource_metadata"));
        assert.equal(logs.join("\n").includes(token), false, `${name} token leaked into logs`);
      }

      // A structurally valid token signed with the deployment secret still works,
      // proving the rejections above are about the token and not the endpoint.
      const ok = await mcpPost(origin, initializeBody, validToken());
      assert.equal(ok.status, 200);
      assert.equal(calls.filter((call) => !isTeamBootstrap(call.url)).length, 0);
      assert.equal(calls.filter((call) => isTeamBootstrap(call.url)).length, 1);
    },
  );
});

test("OAuth tokens are bound to an approved client and this exact resource", async () => {
  await withApp(
    () => ({ body: [], headers: { "content-range": "*/0" } }),
    async ({ origin }) => {
      const resource = "https://mcp.zariszlif.pl/mcp";
      const oauthToken = (client_id: unknown, aud: unknown) =>
        signToken(validClaims({ client_id, aud }));

      const bound = oauthToken("approved-oauth-client", ["authenticated", resource]);
      assert.equal((await mcpPost(origin, initializeBody, bound)).status, 200);

      const rejected: Record<string, string> = {
        foreignClient: oauthToken("another-client", ["authenticated", resource]),
        missingResource: oauthToken("approved-oauth-client", "authenticated"),
        otherResource: oauthToken("approved-oauth-client", [
          "authenticated",
          "https://mcp.zariszlif.pl/other",
        ]),
      };
      for (const [name, token] of Object.entries(rejected)) {
        assert.equal((await mcpPost(origin, initializeBody, token)).status, 401, name);
        const tasks = await fetch(`${origin}/api/tasks`, {
          headers: { authorization: `Bearer ${token}` },
        });
        assert.equal(tasks.status, 401, `${name} on /api/tasks`);
      }

      // First-party browser sessions carry no client_id and keep their access.
      const firstParty = await fetch(`${origin}/api/tasks`, {
        headers: { authorization: `Bearer ${validToken()}` },
      });
      assert.equal(firstParty.status, 200);
    },
  );
});

test("a Google-backed client follows one discovery chain to the enforced resource", async () => {
  // The client learns the metadata URL from the 401, then the resource and the
  // authorization server from the document. The advertised resource must be
  // exactly the audience the verifier enforces, including a deployment
  // override, or a correctly consented token is rejected.
  const audience = "https://mcp.zariszlif.pl/product";
  await withApp(
    () => ({ body: [] }),
    async ({ origin }) => {
      const unauthorized = await mcpPost(origin, initializeBody);
      assert.equal(unauthorized.status, 401);
      const challenge = unauthorized.headers.get("www-authenticate") ?? "";
      assert.equal(
        challenge,
        'Bearer resource_metadata="https://mcp.zariszlif.pl/.well-known/oauth-protected-resource"',
      );

      // Follow the challenge by path on the local test origin: the public
      // origin in the header is deployment configuration, not this listener.
      const metadataPath = new URL(/resource_metadata="([^"]+)"/.exec(challenge)?.[1] ?? "").pathname;
      const metadata = (await (await fetch(`${origin}${metadataPath}`)).json()) as {
        resource: string;
        authorization_servers: string[];
      };
      assert.equal(metadata.resource, audience);
      assert.deepEqual(metadata.authorization_servers, ["https://supabase-staging.example.test/auth/v1"]);

      const bound = signToken(
        validClaims({ client_id: "approved-oauth-client", aud: ["authenticated", audience] }),
      );
      assert.equal((await mcpPost(origin, initializeBody, bound)).status, 200);

      const otherResource = signToken(
        validClaims({
          client_id: "approved-oauth-client",
          aud: ["authenticated", "https://mcp.zariszlif.pl/mcp"],
        }),
      );
      assert.equal((await mcpPost(origin, initializeBody, otherResource)).status, 401);
    },
    { resourceAudience: audience },
  );
});

test("the same user reaches the same task surface with a Google session or an OAuth token", async () => {
  const taskRow = {
    id: "a1b2c3d4-0000-4000-8000-000000000001",
    title: "Kupić latarkę",
    description: "Prywatny opis",
    status: "open",
    due_at: null,
    version: 1,
    created_at: "2026-12-20T10:00:00+00:00",
    updated_at: "2026-12-20T10:00:00+00:00",
    archived_at: null,
    owner_id: TEST_USER_ID,
    idempotency_key: "secret-key-123",
  };
  await withApp(
    () => ({ body: [taskRow], headers: { "content-range": "0-0/1" } }),
    async ({ origin, calls }) => {
      const googleSession = signToken(
        validClaims({ app_metadata: { provider: "google", providers: ["google"] } }),
      );
      const oauthToken = signToken(
        validClaims({
          client_id: "approved-oauth-client",
          aud: ["authenticated", config.resourceAudience],
        }),
      );

      const bodies: string[] = [];
      for (const token of [googleSession, oauthToken]) {
        const response = await mcpPost(
          origin,
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "list_tasks", arguments: {} },
          },
          token,
        );
        assert.equal(response.status, 200);
        bodies.push(JSON.stringify(await response.json()));
      }

      // Both representations carry the same safe DTO: identity comes from the
      // bearer, never from a tool argument, and no owner or idempotency key leaks.
      for (const body of bodies) {
        assert.match(body, /Kupić latarkę/);
        assert.equal(body.includes(TEST_USER_ID), false);
        assert.equal(body.includes("secret-key-123"), false);
      }

      const taskCalls = calls.filter((call) => call.url.includes("/rest/v1/personal_tasks"));
      assert.equal(taskCalls.length, 2);
      assert.equal(new URL(taskCalls[0]!.url).pathname, new URL(taskCalls[1]!.url).pathname);
      assert.equal(new URL(taskCalls[0]!.url).search.includes("owner"), false);
      const authorizations = taskCalls.map((call) => new Headers(call.init.headers).get("authorization"));
      assert.equal(authorizations[0], `Bearer ${googleSession}`);
      assert.equal(authorizations[1], `Bearer ${oauthToken}`);
    },
  );
});

test("GET and DELETE on /mcp are 405 and no other route is exposed", async () => {
  await withApp(
    () => ({ body: [] }),
    async ({ origin }) => {
      for (const method of ["GET", "DELETE", "PUT"]) {
        const response = await fetch(`${origin}/mcp`, { method });
        assert.equal(response.status, 405, `${method} /mcp`);
        assert.equal(response.headers.get("allow"), "POST");
      }
      const unknown = await fetch(`${origin}/admin`);
      assert.equal(unknown.status, 404);
      const sql = await fetch(`${origin}/rest/v1/sprawnosci`);
      assert.equal(sql.status, 404);
    },
  );
});

test("public endpoints expose health, service info and protected-resource metadata", async () => {
  await withApp(
    () => ({ body: [] }),
    async ({ origin }) => {
      const health = await fetch(`${origin}/health`);
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), {
        ok: true,
        name: "zar-i-szlif-product-host-mcp",
        version: "0.2.0",
        // Public health carries only the informational deployment label: no
        // credential, Supabase origin or other configuration value.
        environment: "unit-test",
      });

      const root = await fetch(`${origin}/`);
      assert.equal(root.status, 200);
      const rootJson = (await root.json()) as { mcp?: string };
      assert.equal(rootJson.mcp, "/mcp");

      const expectedMetadata = {
        resource: "https://mcp.zariszlif.pl/mcp",
        // The advertised auth server must be the client-visible origin, never
        // the internal PostgREST URL used server-side.
        authorization_servers: ["https://supabase-staging.example.test/auth/v1"],
        bearer_methods_supported: ["header"],
        scopes_supported: ["email", "profile"],
      };
      // RFC 9728 §3.1: the path-aware URI is what MCP clients probe first, and
      // it must serve the same document as the origin-wide one.
      for (const path of [
        "/.well-known/oauth-protected-resource",
        "/.well-known/oauth-protected-resource/mcp",
      ]) {
        const metadata = await fetch(`${origin}${path}`);
        assert.equal(metadata.status, 200, path);
        const body = await metadata.json();
        assert.deepEqual(body, expectedMetadata, path);
        assert.equal(
          JSON.stringify(body).includes("api-gw"),
          false,
          `an internal Docker alias leaked into client-visible metadata at ${path}`,
        );
      }
      // Only the resource's own path is described, not arbitrary subpaths.
      assert.equal(
        (await fetch(`${origin}/.well-known/oauth-protected-resource/other`)).status,
        404,
      );
    },
  );
});

test("/__release.json reports the canonical repository and the exact commit", async () => {
  await withApp(
    () => ({ body: [] }),
    async ({ origin }) => {
      const response = await fetch(`${origin}/__release.json`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.deepEqual(await response.json(), {
        commit: TEST_COMMIT,
        source: "jtrtdhrst/zar-i-szlif",
      });

      // Exact route only: a subpath is not the provenance document.
      assert.equal((await fetch(`${origin}/__release.json/extra`)).status, 404);
    },
  );
});

test("/__release.json fails closed without a valid SOURCE_COMMIT and health stays up", async () => {
  const rejected: Array<string | null> = [
    null,
    "",
    "   ",
    "not-a-commit",
    "e5880d5",
    TEST_COMMIT.slice(0, 39),
    `${TEST_COMMIT}0`,
    "z".repeat(40),
    `refs/heads/${TEST_COMMIT}`,
  ];
  for (const sourceCommit of rejected) {
    await withApp(
      () => ({ body: [] }),
      async ({ origin }) => {
        const response = await fetch(`${origin}/__release.json`);
        assert.equal(response.status, 503, JSON.stringify(sourceCommit));
        assert.equal(response.headers.get("cache-control"), "no-store");
        const body = (await response.json()) as Record<string, unknown>;
        assert.deepEqual(body, { error: "release_provenance_unavailable" });
        if (sourceCommit) {
          assert.equal(
            JSON.stringify(body).includes(sourceCommit),
            false,
            "the raw revision must never be echoed",
          );
        }
        // Missing provenance must not take liveness down: the image-backed
        // production resource has no SOURCE_COMMIT.
        assert.equal((await fetch(`${origin}/health`)).status, 200);
      },
      { sourceCommit },
    );
  }
});

test("/health reports MCP_ENVIRONMENT for explicit, default and blank values", async () => {
  const baseEnv: NodeJS.ProcessEnv = {
    SUPABASE_URL: "http://api-gw-r2gnunvpkqwmuew1tupbf7lx:8000",
    SUPABASE_ANON_KEY: "anon-key-for-tests",
    SUPABASE_JWT_SECRET: TEST_SECRET,
  };
  const cases: Array<{ label: string; env: NodeJS.ProcessEnv; expected: string }> = [
    // Trimmed verbatim, exactly like the tool responses report it.
    { label: "explicit", env: { ...baseEnv, MCP_ENVIRONMENT: "  preview\n" }, expected: "preview" },
    { label: "default", env: { ...baseEnv }, expected: "unknown" },
    { label: "blank", env: { ...baseEnv, MCP_ENVIRONMENT: "   " }, expected: "unknown" },
  ];

  for (const { label, env, expected } of cases) {
    const loaded = loadConfig(env);
    assert.equal(loaded.environment, expected, `${label}: resolved config`);
    await withApp(
      () => ({ body: [] }),
      async ({ origin }) => {
        const health = await fetch(`${origin}/health`);
        assert.equal(health.status, 200, `${label}: status`);
        assert.deepEqual(
          await health.json(),
          {
            ok: true,
            name: "zar-i-szlif-product-host-mcp",
            version: "0.2.0",
            environment: expected,
          },
          `${label}: health payload`,
        );
      },
      { environment: loaded.environment },
    );
  }
});

test("an authenticated but malformed JSON body is a 400", async () => {
  await withApp(
    () => ({ body: [] }),
    async ({ origin }) => {
      const response = await fetch(`${origin}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${validToken()}`,
        },
        body: "{not json",
      });
      assert.equal(response.status, 400);
    },
  );
});

test("the caller subject is never the service identity: each request forwards its own token", async () => {
  await withApp(
    () => ({ body: [sampleRow()], headers: { "content-range": "0-0/1" } }),
    async ({ origin, calls }) => {
      const first = validToken();
      const second = validToken({ sub: "11111111-2222-4333-8444-555555555555" });
      await mcpPost(origin, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "list_sprawnosci", arguments: {} } }, first);
      await mcpPost(origin, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "list_sprawnosci", arguments: {} } }, second);
      const dataCalls = calls.filter((call) => !isTeamBootstrap(call.url));
      assert.deepEqual(
        dataCalls.map((call) => (call.init.headers as Record<string, string>).authorization),
        [`Bearer ${first}`, `Bearer ${second}`],
      );
      // Enrollment runs before every authenticated surface with that same
      // caller token; it never becomes a data query.
      assert.deepEqual(
        calls.filter((call) => isTeamBootstrap(call.url)).map((call) => (call.init.headers as Record<string, string>).authorization),
        [`Bearer ${first}`, `Bearer ${second}`],
      );
      assert.equal(calls[0]?.url.includes(TEST_USER_ID), false, "actor id must not be injected into SQL-facing URLs");
    },
  );
});

test("both tool surfaces report MCP_ENVIRONMENT and keep every existing field", async () => {
  await withApp(
    () => ({ body: [sampleRow()], headers: { "content-range": "0-0/1" } }),
    async ({ origin, calls }) => {
      const token = validToken();

      const listResponse = await mcpPost(
        origin,
        {
          jsonrpc: "2.0",
          id: 12,
          method: "tools/call",
          params: { name: "list_sprawnosci", arguments: {} },
        },
        token,
      );
      const listJson = (await listResponse.json()) as {
        result?: { isError?: boolean; content?: Array<{ text: string }> };
      };
      assert.equal(listJson.result?.isError, undefined);
      const listPayload = JSON.parse(listJson.result?.content?.[0]?.text ?? "{}") as Record<string, unknown>;
      assert.equal(listPayload.environment, "staging");
      assert.deepEqual(
        Object.keys(listPayload).sort(),
        ["count", "environment", "items", "limit", "offset"],
        "the list surface adds environment and keeps every existing field",
      );

      const id = String(sampleRow().id);
      const getResponse = await mcpPost(
        origin,
        {
          jsonrpc: "2.0",
          id: 13,
          method: "tools/call",
          params: { name: "get_sprawnosc", arguments: { id } },
        },
        token,
      );
      const getJson = (await getResponse.json()) as {
        result?: { isError?: boolean; content?: Array<{ text: string }> };
      };
      assert.equal(getJson.result?.isError, undefined);
      const getPayload = JSON.parse(getJson.result?.content?.[0]?.text ?? "{}") as Record<string, unknown>;
      assert.equal(getPayload.environment, "staging");
      assert.deepEqual(
        Object.keys(getPayload).sort(),
        [
          "aspekt",
          "environment",
          "grupa",
          "grupa_label",
          "id",
          "opis",
          "poziom",
          "tagi",
          "tytul",
          "wymagania",
          "zaktualizowano",
        ],
        "the get surface keeps the whole fixed projection and adds environment",
      );
      assert.equal(getPayload.id, id);
      assert.equal(getPayload.tytul, "Rozpalanie ognia");

      // The label is reporting only: it must not reach the data path.
      assert.equal(
        calls.some((call) => call.url.includes("staging")),
        false,
        "the environment label leaked into a PostgREST query",
      );
    },
    { environment: "staging" },
  );
});


test("first authenticated MCP access enrolls the caller before the tool, and repeats safely", async () => {
  await withApp(
    () => ({ body: [sampleRow()], headers: { "content-range": "0-0/1" } }),
    async ({ origin, calls }) => {
      const token = validToken();
      const body = {
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: { name: "list_sprawnosci", arguments: {} },
      };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        assert.equal((await mcpPost(origin, body, token)).status, 200);
      }

      // No team-panel request exists in this flow: each stateless MCP request
      // enrolls first, then runs exactly one catalog query.
      assert.deepEqual(
        calls.map((call) => (isTeamBootstrap(call.url) ? "team" : "data")),
        ["team", "data", "team", "data"],
      );
      for (const call of calls) {
        assert.equal((call.init.headers as Record<string, string>).authorization, `Bearer ${token}`);
      }
      const bootstrap = calls.filter((call) => isTeamBootstrap(call.url));
      assert.equal(bootstrap[0]?.init.body, "{}");
      assert.equal(bootstrap[0]?.url.includes(TEST_TEAM_ID), false);
    },
  );
});

test("Mautic contact and tag routes require a Product leader and map only fixed safe actions", async () => {
  const calls: Array<{ action: string; args: unknown[] }> = [];
  const mautic: MauticContactsService = {
    search: async (search) => { calls.push({ action: "search", args: [search] }); return { items: [] }; },
    get: async (id) => { calls.push({ action: "get", args: [id] }); return { id }; },
    create: async (contact) => { calls.push({ action: "create", args: [contact] }); return { id: 77 }; },
    update: async (id, contact) => { calls.push({ action: "update", args: [id, contact] }); return { id }; },
    tags: async (search) => { calls.push({ action: "tags", args: [search] }); return { tags: [] }; },
    addTags: async (id, tags) => { calls.push({ action: "addTags", args: [id, tags] }); return { id, tags }; },
  };
  const teamReply = (url: string): StubReply => {
    if (url.includes("/rest/v1/product_teams?")) {
      return { body: [{ id: TEST_TEAM_ID, name: "Team", retired_at: null }] };
    }
    if (url.includes("/rest/v1/product_team_memberships?")) {
      return { body: [{ user_id: TEST_USER_ID, role: "druzynowy", joined_at: "2026-01-01", left_at: null }] };
    }
    if (url.includes("/rest/v1/product_team_invitations?")) return { body: [] };
    return { body: [] };
  };

  await withApp(
    (url) => teamReply(url),
    async ({ origin }) => {
      const headers = { authorization: `Bearer ${validToken()}`, "content-type": "application/json" };
      const created = await fetch(`${origin}/api/mautic/contacts`, {
        method: "POST", headers, body: JSON.stringify({ email: "synthetic@example.test", firstName: "Test" }),
      });
      assert.equal(created.status, 201);
      assert.deepEqual(calls.at(-1), {
        action: "create",
        args: [{ email: "synthetic@example.test", firstName: "Test" }],
      });
      assert.equal((await fetch(`${origin}/api/mautic/contacts/77`, { headers })).status, 200);
      const updated = await fetch(`${origin}/api/mautic/contacts/77`, {
        method: "PATCH", headers, body: JSON.stringify({ firstName: "Changed" }),
      });
      assert.equal(updated.status, 200);
      const tagged = await fetch(`${origin}/api/mautic/contacts/77/tags`, {
        method: "POST", headers, body: JSON.stringify({ tags: ["product-registered"] }),
      });
      assert.equal(tagged.status, 200);
      assert.deepEqual(calls.at(-1), { action: "addTags", args: [77, ["product-registered"]] });

      const deniedArg = await fetch(`${origin}/api/mautic/contacts/77`, {
        method: "PATCH", headers, body: JSON.stringify({ doNotContact: true }),
      });
      assert.equal(deniedArg.status, 400);
      const deniedTool = await fetch(`${origin}/api/mautic/campaigns/activate`, { method: "POST", headers });
      assert.equal(deniedTool.status, 405);
      assert.equal(calls.some((call) => call.action === "activateCampaign"), false);
      const unauthenticated = await fetch(`${origin}/api/mautic/contacts`);
      assert.equal(unauthenticated.status, 401);
    },
    {},
    undefined,
    undefined,
    mautic,
  );
});

test("Mautic routes deny ordinary Product members", async () => {
  const mautic: MauticContactsService = {
    search: async () => ({}), get: async () => ({}), create: async () => ({}),
    update: async () => ({}), tags: async () => ({}), addTags: async () => ({}),
  };
  await withApp(
    (url) => url.includes("/rest/v1/product_teams?")
      ? { body: [{ id: TEST_TEAM_ID, name: "Team", retired_at: null }] }
      : url.includes("/rest/v1/product_team_memberships?")
        ? { body: [{ user_id: TEST_USER_ID, role: "member", joined_at: "2026-01-01", left_at: null }] }
        : { body: [] },
    async ({ origin }) => {
      const response = await fetch(`${origin}/api/mautic/contacts`, {
        headers: { authorization: `Bearer ${validToken()}` },
      });
      assert.equal(response.status, 403);
    },
    {},
    undefined,
    undefined,
    mautic,
  );
});

test("an identity the team database refuses is denied before any tool runs", async () => {
  await withApp(
    () => ({ body: [sampleRow()], headers: { "content-range": "0-0/1" } }),
    async ({ origin, calls, logs }) => {
      // No email claim: the token cannot represent a confirmed Product identity.
      const token = validToken({ email: undefined });
      const response = await mcpPost(
        origin,
        {
          jsonrpc: "2.0",
          id: 21,
          method: "tools/call",
          params: { name: "list_sprawnosci", arguments: {} },
        },
        token,
      );
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), {
        error: "team_enrollment_required",
        error_description: "a confirmed email identity is required to join a team",
      });
      assert.equal(calls.filter((call) => !isTeamBootstrap(call.url)).length, 0);
      assert.equal(logs.join("\n").includes(token), false);
      assert.equal(logs.join("\n").includes("database detail"), false);
    },
    {},
    () => ({ status: 400, body: { code: "22023", message: "database detail" } }),
  );
});

test("enrollment upstream failures never fall through to the tool", async () => {
  const call = {
    jsonrpc: "2.0",
    id: 22,
    method: "tools/call",
    params: { name: "list_sprawnosci", arguments: {} },
  };

  await withApp(
    () => ({ body: [sampleRow()], headers: { "content-range": "0-0/1" } }),
    async ({ origin, calls }) => {
      const response = await mcpPost(origin, call, validToken());
      assert.equal(response.status, 502);
      assert.deepEqual(await response.json(), { error: "upstream_error" });
      assert.equal(calls.filter((entry) => !isTeamBootstrap(entry.url)).length, 0);
    },
    {},
    () => ({ status: 500, body: { message: "upstream down" } }),
  );

  await withApp(
    () => ({ body: [sampleRow()], headers: { "content-range": "0-0/1" } }),
    async ({ origin }) => {
      const response = await mcpPost(origin, call, validToken());
      assert.equal(response.status, 401);
      assert.match(response.headers.get("www-authenticate") ?? "", /resource_metadata=/);
    },
    {},
    () => ({ status: 401, body: { message: "token rejected by PostgREST" } }),
  );
});
