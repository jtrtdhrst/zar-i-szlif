import test from "node:test";
import assert from "node:assert/strict";
import { createMauticRegistrationService } from "../src/mautic-registration.ts";

const SUPABASE_URL = "http://supabase.test";
const SECRET = "hook-secret";

function makeEvent(overrides: Record<string, unknown> = {}) {
  return {
    id: "evt-1",
    user_id: "user-1",
    email: "user@example.com",
    confirmed_at: "2026-12-26T10:00:00Z",
    previous_confirmed_at: null,
    attempt_count: 1,
    ...overrides,
  };
}

function makeService(fetchImpl: (url: string, init?: RequestInit) => Promise<Response>) {
  return createMauticRegistrationService({
    enabled: true,
    webhookSecret: SECRET,
    mcpUrl: "http://bridge/mcp",
    mcpToken: "bridge-token",
    supabaseUrl: SUPABASE_URL,
    supabaseAnonKey: "anon-key",
    fetchImpl: fetchImpl as typeof fetch,
  });
}

function initOk() {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function mcpOk(result: unknown) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 2, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function mcpToolResult(payload: unknown) {
  return mcpOk({ content: [{ type: "text", text: JSON.stringify(payload) }] });
}

function rpcOk(payload: unknown) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

test("consumer disabled returns zero summary without network", async () => {
  const service = createMauticRegistrationService({
    enabled: true,
    webhookSecret: SECRET,
    mcpUrl: "http://bridge/mcp",
    mcpToken: "bridge-token",
  });
  const result = await service.drainOnce();
  assert.deepEqual(result, { claimed: 0, succeeded: 0, failed: 0, dead: 0 });
});

test("consumer claims, delivers and acknowledges success", async () => {
  let getContactCalls = 0;
  const calls: { rpc: string[]; tools: string[]; completes: any[] } = { rpc: [], tools: [], completes: [] };
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (url.includes("/rest/v1/rpc/zari_claim_registration_events")) {
      calls.rpc.push("claim");
      return rpcOk([makeEvent()]);
    }
    if (url.includes("/rest/v1/rpc/zari_complete_registration_event")) {
      calls.rpc.push("complete");
      calls.completes.push(body);
      return rpcOk(null);
    }
    if (body.method === "initialize") return initOk();
    const tool = body.params.name as string;
    calls.tools.push(tool);
    if (tool === "list_tags") {
      return mcpToolResult({ total: 1, tags: [{ tag: "product-registered" }] });
    }
    if (tool === "get_contact") {
      getContactCalls += 1;
      const tags = getContactCalls >= 2 ? ["product-registered"] : [];
      return mcpToolResult({ contact: { id: 7, email: "user@example.com", tags } });
    }
    if (tool === "add_contact_tags") {
      return mcpToolResult({ ok: true });
    }
    throw new Error("unexpected tool " + tool);
  };
  const service = makeService(fetchImpl);
  const summary = await service.drainOnce();
  assert.equal(summary.claimed, 1);
  assert.equal(summary.succeeded, 1);
  assert.equal(summary.failed, 0);
  assert.equal(summary.dead, 0);
  assert.ok(calls.tools.includes("add_contact_tags"));
  assert.equal(calls.completes.length, 1);
  assert.equal(calls.completes[0].p_success, true);
});

test("consumer retries transient failure and marks failed", async () => {
  const completes: any[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (url.includes("/rest/v1/rpc/zari_claim_registration_events")) {
      return rpcOk([makeEvent()]);
    }
    if (url.includes("/rest/v1/rpc/zari_complete_registration_event")) {
      completes.push(body);
      return rpcOk(null);
    }
    if (body.method === "initialize") return initOk();
    const tool = body.params.name as string;
    if (tool === "list_tags") {
      // tag lookup network failure -> retryable
      return new Response("", { status: 500 });
    }
    throw new Error("unexpected tool " + tool);
  };
  const service = makeService(fetchImpl);
  const summary = await service.drainOnce();
  assert.equal(summary.claimed, 1);
  assert.equal(summary.failed, 1);
  assert.equal(summary.succeeded, 0);
  assert.equal(completes[0].p_success, false);
  assert.equal(completes[0].p_retryable, true);
});

test("consumer dead-letters permanent failure", async () => {
  const completes: any[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (url.includes("/rest/v1/rpc/zari_claim_registration_events")) {
      return rpcOk([makeEvent()]);
    }
    if (url.includes("/rest/v1/rpc/zari_complete_registration_event")) {
      completes.push(body);
      return rpcOk(null);
    }
    if (body.method === "initialize") return initOk();
    const tool = body.params.name as string;
    if (tool === "list_tags") {
      return mcpToolResult({ total: 0, tags: [] }); // tag missing -> permanent
    }
    throw new Error("unexpected tool " + tool);
  };
  const service = makeService(fetchImpl);
  const summary = await service.drainOnce();
  assert.equal(summary.dead, 1);
  assert.equal(completes[0].p_success, false);
  assert.equal(completes[0].p_retryable, false);
});

test("consumer crash/replay processes same event twice idempotently", async () => {
  let processCount = 0;
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (url.includes("/rest/v1/rpc/zari_claim_registration_events")) {
      // First drain claims; second drain re-claims the same row (simulating stale processing reclaim).
      return rpcOk([makeEvent()]);
    }
    if (url.includes("/rest/v1/rpc/zari_complete_registration_event")) {
      return rpcOk(null);
    }
    if (body.method === "initialize") return initOk();
    const tool = body.params.name as string;
    if (tool === "list_tags") {
      return mcpToolResult({ total: 1, tags: [{ tag: "product-registered" }] });
    }
    if (tool === "get_contact") {
      processCount += 1;
      return mcpToolResult({ contact: { id: 7, email: "user@example.com", tags: ["product-registered"] } });
    }
    if (tool === "add_contact_tags") {
      return mcpToolResult({ ok: true });
    }
    throw new Error("unexpected tool " + tool);
  };
  const service = makeService(fetchImpl);
  const first = await service.drainOnce();
  const second = await service.drainOnce();
  assert.equal(first.succeeded, 1);
  assert.equal(second.succeeded, 1);
  assert.equal(processCount, 4); // two get_contact reads per drain (existing + readback) x2 drains
});

test("startConsumer returns a stop function", () => {
  const service = createMauticRegistrationService({
    enabled: true,
    webhookSecret: SECRET,
    mcpUrl: "http://bridge/mcp",
    mcpToken: "bridge-token",
    supabaseUrl: SUPABASE_URL,
    supabaseAnonKey: "anon-key",
    drainIntervalMs: 0,
  });
  const stop = service.startConsumer();
  assert.equal(typeof stop, "function");
  stop();
});
