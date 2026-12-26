import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/http.ts";
import { createLogger } from "../src/logger.ts";
import { createMauticRegistrationService } from "../src/mautic-registration.ts";
import type { Config } from "../src/config.ts";

const config: Config = {
  port: 8080,
  publicOrigin: "https://mcp.zariszlif.pl",
  productWebOrigin: "https://panel.zariszlif.pl",
  supabaseUrl: "http://api-gw:8000",
  supabasePublicUrl: "https://supabase.example.test",
  supabasePublicUrlSource: "explicit",
  supabaseAnonKey: "anon",
  jwtSecret: "secret",
  jwtIssuer: undefined,
  jwtLegacyIssuer: undefined,
  jwtLegacyIssuerUntil: undefined,
  jwksUrl: "https://example.test/jwks",
  resourceAudience: "https://mcp.zariszlif.pl/mcp",
  oauthClientIds: [],
  environment: "test",
  logLevel: "error",
  sourceCommit: null,
  teamTasksPocEnabled: false,
};

function makeService(overrides: Record<string, unknown> = {}, fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>) {
  return createMauticRegistrationService({
    enabled: true,
    webhookSecret: "hook-secret",
    mcpUrl: "http://bridge/mcp",
    mcpToken: "bridge-token",
    fetchImpl: fetchImpl as typeof fetch,
    ...overrides,
  });
}

function mcpOk(result: unknown) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 2, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function initOk() {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function toolRouter(handlers: Record<string, (args: any) => Response | Promise<Response>>) {
  let getCalls = 0;
  return async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === "initialize") return initOk();
    const tool = body.params.name as string;
    const args = body.params.arguments;
    if (tool === "get_contact") {
      getCalls += 1;
    }
    const handler = handlers[tool];
    if (!handler) throw new Error("unexpected tool " + tool);
    return handler({ ...args, __getCalls: getCalls });
  };
}

async function post(app: any, path: string, body: unknown, headers: Record<string, string> = {}) {
  const server = app;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const json = await response.json().catch(() => ({}));
    return { status: response.status, body: json };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("wrong secret is denied", async () => {
  const service = makeService();
  const app = createApp({
    config,
    logger: createLogger("error"),
    authenticate: async () => ({ sub: "user", clientId: undefined }),
    repository: {} as never,
    tasks: {} as never,
    teamTasks: {} as never,
    teams: {} as never,
    mauticRegistration: service,
  });
  const result = await post(app, "/api/registration/mautic", {
    type: "INSERT", schema: "auth", table: "users",
    record: { email: "a@example.com", email_confirmed_at: "2026-01-01T00:00:00Z" },
  }, { "x-mautic-webhook-secret": "wrong" });
  assert.equal(result.status, 401);
});

test("unconfirmed registration is ignored", async () => {
  const service = makeService();
  const app = createApp({
    config,
    logger: createLogger("error"),
    authenticate: async () => ({ sub: "user", clientId: undefined }),
    repository: {} as never,
    tasks: {} as never,
    teamTasks: {} as never,
    teams: {} as never,
    mauticRegistration: service,
  });
  const result = await post(app, "/api/registration/mautic", {
    type: "INSERT", schema: "auth", table: "users",
    record: { email: "a@example.com" },
  }, { "x-mautic-webhook-secret": "hook-secret" });
  assert.equal(result.status, 202);
  assert.equal((result.body as any).queued, false);
  assert.equal((result.body as any).reason, "unconfirmed");
});

test("already-confirmed update is ignored", async () => {
  const service = makeService();
  const app = createApp({
    config,
    logger: createLogger("error"),
    authenticate: async () => ({ sub: "user", clientId: undefined }),
    repository: {} as never,
    tasks: {} as never,
    teamTasks: {} as never,
    teams: {} as never,
    mauticRegistration: service,
  });
  const result = await post(app, "/api/registration/mautic", {
    type: "UPDATE", schema: "auth", table: "users",
    record: { email: "a@example.com", email_confirmed_at: "2026-01-01T00:00:00Z" },
    old_record: { email: "a@example.com", email_confirmed_at: "2025-01-01T00:00:00Z" },
  }, { "x-mautic-webhook-secret": "hook-secret" });
  assert.equal(result.status, 202);
  assert.equal((result.body as any).queued, false);
  assert.equal((result.body as any).reason, "already_confirmed");
});

test("malformed payload is rejected", async () => {
  const service = makeService();
  const app = createApp({
    config,
    logger: createLogger("error"),
    authenticate: async () => ({ sub: "user", clientId: undefined }),
    repository: {} as never,
    tasks: {} as never,
    teamTasks: {} as never,
    teams: {} as never,
    mauticRegistration: service,
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  const { port } = app.address() as AddressInfo;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/registration/mautic`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mautic-webhook-secret": "hook-secret" },
      body: "{not json",
    });
    assert.equal(response.status, 400);
  } finally {
    await new Promise<void>((resolve) => app.close(() => resolve()));
  }
});

test("disabled mode does not queue", async () => {
  const service = makeService({ enabled: false });
  const app = createApp({
    config,
    logger: createLogger("error"),
    authenticate: async () => ({ sub: "user", clientId: undefined }),
    repository: {} as never,
    tasks: {} as never,
    teamTasks: {} as never,
    teams: {} as never,
    mauticRegistration: service,
  });
  const result = await post(app, "/api/registration/mautic", {
    type: "INSERT", schema: "auth", table: "users",
    record: { email: "a@example.com", email_confirmed_at: "2026-01-01T00:00:00Z" },
  }, { "x-mautic-webhook-secret": "hook-secret" });
  assert.equal(result.status, 202);
  assert.equal((result.body as any).queued, false);
  assert.equal((result.body as any).reason, "disabled");
});

test("not configured returns 503", async () => {
  const service = makeService({ mcpToken: "" });
  const app = createApp({
    config,
    logger: createLogger("error"),
    authenticate: async () => ({ sub: "user", clientId: undefined }),
    repository: {} as never,
    tasks: {} as never,
    teamTasks: {} as never,
    teams: {} as never,
    mauticRegistration: service,
  });
  const result = await post(app, "/api/registration/mautic", {
    type: "INSERT", schema: "auth", table: "users",
    record: { email: "a@example.com", email_confirmed_at: "2026-01-01T00:00:00Z" },
  }, { "x-mautic-webhook-secret": "hook-secret" });
  assert.equal(result.status, 503);
});

test("transient MCP failure returns retryable 502", async () => {
  const fetchImpl = async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === "initialize") return initOk();
    return new Response("server error", { status: 500 });
  };
  const service = makeService({}, fetchImpl);
  const app = createApp({
    config,
    logger: createLogger("error"),
    authenticate: async () => ({ sub: "user", clientId: undefined }),
    repository: {} as never,
    tasks: {} as never,
    teamTasks: {} as never,
    teams: {} as never,
    mauticRegistration: service,
  });
  const result = await post(app, "/api/registration/mautic", {
    type: "INSERT", schema: "auth", table: "users",
    record: { email: "a@example.com", email_confirmed_at: "2026-01-01T00:00:00Z" },
  }, { "x-mautic-webhook-secret": "hook-secret" });
  assert.equal(result.status, 502);
  assert.equal((result.body as any).retryable, true);
});

test("missing tag is permanent and not retryable", async () => {
  const fetchImpl = toolRouter({
    list_tags: () => mcpOk({ content: [{ type: "text", text: 'Found 0 tags:\n{"total":0,"tags":[]}' }] }),
  });
  const service = makeService({}, fetchImpl);
  const app = createApp({
    config,
    logger: createLogger("error"),
    authenticate: async () => ({ sub: "user", clientId: undefined }),
    repository: {} as never,
    tasks: {} as never,
    teamTasks: {} as never,
    teams: {} as never,
    mauticRegistration: service,
  });
  const result = await post(app, "/api/registration/mautic", {
    type: "INSERT", schema: "auth", table: "users",
    record: { email: "a@example.com", email_confirmed_at: "2026-01-01T00:00:00Z" },
  }, { "x-mautic-webhook-secret": "hook-secret" });
  assert.equal(result.status, 202);
  assert.equal((result.body as any).queued, false);
  assert.equal((result.body as any).reason, "tag_missing");
});

test("happy path creates contact and tag", async () => {
  let getCalls = 0;
  const fetchImpl = async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === "initialize") return initOk();
    const tool = body.params.name;
    if (tool === "list_tags") {
      return mcpOk({ content: [{ type: "text", text: 'Found 1 tags:\n{"total":1,"tags":[{"tag":"product-registered"}]}' }] });
    }
    if (tool === "get_contact") {
      getCalls += 1;
      if (getCalls === 1) {
        return mcpOk({ content: [{ type: "text", text: "No contact found with email: a@example.com" }] });
      }
      return mcpOk({ content: [{ type: "text", text: 'Contact details:\n{"id":42,"email":"a@example.com","tags":[{"tag":"product-registered"}]}' }] });
    }
    if (tool === "create_contact") {
      return mcpOk({ content: [{ type: "text", text: 'Contact created successfully:\n{"id":42,"email":"a@example.com","tags":[{"tag":"product-registered"}]}' }] });
    }
    throw new Error("unexpected tool " + tool);
  };
  const service = makeService({}, fetchImpl);
  const app = createApp({
    config,
    logger: createLogger("error"),
    authenticate: async () => ({ sub: "user", clientId: undefined }),
    repository: {} as never,
    tasks: {} as never,
    teamTasks: {} as never,
    teams: {} as never,
    mauticRegistration: service,
  });
  const result = await post(app, "/api/registration/mautic", {
    type: "INSERT", schema: "auth", table: "users",
    record: { email: "a@example.com", email_confirmed_at: "2026-01-01T00:00:00Z" },
  }, { "x-mautic-webhook-secret": "hook-secret" });
  assert.equal(result.status, 202);
  assert.equal((result.body as any).queued, true);
  assert.equal((result.body as any).action, "created");
});

test("existing contact is idempotent and tagged", async () => {
  const fetchImpl = async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === "initialize") return initOk();
    const tool = body.params.name;
    if (tool === "list_tags") {
      return mcpOk({ content: [{ type: "text", text: 'Found 1 tags:\n{"total":1,"tags":[{"tag":"product-registered"}]}' }] });
    }
    if (tool === "get_contact") {
      return mcpOk({ content: [{ type: "text", text: 'Contact details:\n{"id":7,"email":"a@example.com","tags":[]}' }] });
    }
    if (tool === "add_contact_tags") {
      return mcpOk({ content: [{ type: "text", text: "Tags confirmed" }] });
    }
    throw new Error("unexpected tool " + tool);
  };
  // second get_contact after add should show tag; handle by counter
  let getCalls = 0;
  const fetchImpl2 = async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === "initialize") return initOk();
    const tool = body.params.name;
    if (tool === "list_tags") {
      return mcpOk({ content: [{ type: "text", text: 'Found 1 tags:\n{"total":1,"tags":[{"tag":"product-registered"}]}' }] });
    }
    if (tool === "get_contact") {
      getCalls += 1;
      if (getCalls === 1) {
        return mcpOk({ content: [{ type: "text", text: 'Contact details:\n{"id":7,"email":"a@example.com","tags":[]}' }] });
      }
      return mcpOk({ content: [{ type: "text", text: 'Contact details:\n{"id":7,"email":"a@example.com","tags":[{"tag":"product-registered"}]}' }] });
    }
    if (tool === "add_contact_tags") {
      return mcpOk({ content: [{ type: "text", text: "Tags confirmed" }] });
    }
    throw new Error("unexpected tool " + tool);
  };
  const service = makeService({}, fetchImpl2);
  const app = createApp({
    config,
    logger: createLogger("error"),
    authenticate: async () => ({ sub: "user", clientId: undefined }),
    repository: {} as never,
    tasks: {} as never,
    teamTasks: {} as never,
    teams: {} as never,
    mauticRegistration: service,
  });
  const result = await post(app, "/api/registration/mautic", {
    type: "INSERT", schema: "auth", table: "users",
    record: { email: "a@example.com", email_confirmed_at: "2026-01-01T00:00:00Z" },
  }, { "x-mautic-webhook-secret": "hook-secret" });
  assert.equal(result.status, 202);
  assert.equal((result.body as any).queued, true);
  assert.equal((result.body as any).action, "existing");
});

test("replay after transient failure eventually succeeds", async () => {
  let attempts = 0;
  const fetchImpl = async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === "initialize") return initOk();
    attempts += 1;
    if (attempts <= 2) {
      return new Response("server error", { status: 500 });
    }
    const tool = body.params.name;
    if (tool === "list_tags") {
      return mcpOk({ content: [{ type: "text", text: 'Found 1 tags:\n{"total":1,"tags":[{"tag":"product-registered"}]}' }] });
    }
    if (tool === "get_contact") {
      return mcpOk({ content: [{ type: "text", text: "No contact found with email: a@example.com" }] });
    }
    if (tool === "create_contact") {
      return mcpOk({ content: [{ type: "text", text: 'Contact created successfully:\n{"id":42,"email":"a@example.com","tags":[{"tag":"product-registered"}]}' }] });
    }
    throw new Error("unexpected tool " + tool);
  };
  const service = makeService({ maxAttempts: 1 }, fetchImpl);
  const app = createApp({
    config,
    logger: createLogger("error"),
    authenticate: async () => ({ sub: "user", clientId: undefined }),
    repository: {} as never,
    tasks: {} as never,
    teamTasks: {} as never,
    teams: {} as never,
    mauticRegistration: service,
  });
  const payload = {
    type: "INSERT", schema: "auth", table: "users",
    record: { email: "a@example.com", email_confirmed_at: "2026-01-01T00:00:00Z" },
  };
  const first = await post(app, "/api/registration/mautic", payload, { "x-mautic-webhook-secret": "hook-secret" });
  assert.equal(first.status, 502);
  attempts = 0;
  // second replay: reset counter by reusing; simulate success on first attempt now
  const fetchImpl2 = async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === "initialize") return initOk();
    const tool = body.params.name;
    if (tool === "list_tags") {
      return mcpOk({ content: [{ type: "text", text: 'Found 1 tags:\n{"total":1,"tags":[{"tag":"product-registered"}]}' }] });
    }
    if (tool === "get_contact") {
      return mcpOk({ content: [{ type: "text", text: 'Contact details:\n{"id":42,"email":"a@example.com","tags":[{"tag":"product-registered"}]}' }] });
    }
    if (tool === "add_contact_tags") {
      return mcpOk({ content: [{ type: "text", text: "Tags confirmed" }] });
    }
    throw new Error("unexpected tool " + tool);
  };
  const service2 = makeService({ maxAttempts: 2 }, fetchImpl2);
  const app2 = createApp({
    config,
    logger: createLogger("error"),
    authenticate: async () => ({ sub: "user", clientId: undefined }),
    repository: {} as never,
    tasks: {} as never,
    teamTasks: {} as never,
    teams: {} as never,
    mauticRegistration: service2,
  });
  const second = await post(app2, "/api/registration/mautic", payload, { "x-mautic-webhook-secret": "hook-secret" });
  assert.equal(second.status, 202);
  assert.equal((second.body as any).queued, true);
});

test("duplicate confirmed INSERT replay is idempotent", async () => {
  const fetchImpl = async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === "initialize") return initOk();
    const tool = body.params.name;
    if (tool === "list_tags") {
      return mcpOk({ content: [{ type: "text", text: 'Found 1 tags:\n{"total":1,"tags":[{"tag":"product-registered"}]}' }] });
    }
    if (tool === "get_contact") {
      return mcpOk({ content: [{ type: "text", text: 'Contact details:\n{"id":7,"email":"a@example.com","tags":[{"tag":"product-registered"}]}' }] });
    }
    if (tool === "add_contact_tags") {
      return mcpOk({ content: [{ type: "text", text: "Tags confirmed" }] });
    }
    throw new Error("unexpected tool " + tool);
  };
  const service = makeService({}, fetchImpl);
  const app = createApp({
    config,
    logger: createLogger("error"),
    authenticate: async () => ({ sub: "user", clientId: undefined }),
    repository: {} as never,
    tasks: {} as never,
    teamTasks: {} as never,
    teams: {} as never,
    mauticRegistration: service,
  });
  const payload = {
    type: "INSERT", schema: "auth", table: "users",
    record: { email: "a@example.com", email_confirmed_at: "2026-01-01T00:00:00Z" },
  };
  const first = await post(app, "/api/registration/mautic", payload, { "x-mautic-webhook-secret": "hook-secret" });
  const second = await post(app, "/api/registration/mautic", payload, { "x-mautic-webhook-secret": "hook-secret" });
  assert.equal(first.status, 202);
  assert.equal(second.status, 202);
});
