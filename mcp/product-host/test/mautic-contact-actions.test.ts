import test from "node:test";
import assert from "node:assert/strict";
import {
  MauticActionForbiddenError,
  MauticContactActionService,
  MauticContactAmbiguousError,
  MauticContactNotFoundError,
  MauticEmailConfirmationError,
  MauticUpstreamError,
} from "../src/mautic-contact-actions.ts";

interface RecordedCall {
  url: string;
  method: string;
  body: string;
  authorization: string;
}

interface RecordedToolCall {
  surface: "read" | "edit";
  name: string;
  arguments: { [key: string]: unknown };
}

type SearchPayload = { total?: unknown; contacts?: unknown };

interface FakeState {
  tags: string[];
  points: number;
  createdTags: string[];
  contactAdds: string[][];
  pointPosts: number;
  calls: RecordedCall[];
  toolCalls: string[];
  toolRequests: RecordedToolCall[];
  searchPayload: SearchPayload | null;
  tagListPayload: unknown;
  userId: string | null;
  userEmail: string;
  userConfirmed: boolean;
  failTagWrite: boolean;
  failPoints: "throw" | "noop" | null;
}

function newState(): FakeState {
  return {
    tags: ["existing"],
    points: 10,
    createdTags: [],
    contactAdds: [],
    pointPosts: 0,
    calls: [],
    toolCalls: [],
    toolRequests: [],
    searchPayload: { total: "1", contacts: { "7": { id: 7, email: "user@example.com" } } },
    tagListPayload: { total: 0, tags: {} },
    userId: "user-1",
    userEmail: "User@Example.com",
    userConfirmed: true,
    failTagWrite: false,
    failPoints: null,
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function mcpResult(id: number | null, text: string): Response {
  return jsonResponse({
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text }] },
  });
}

const MCP_CONFIG = {
  baseUrl: "https://mautic-mcp.internal",
  token: "mcp-shared-secret",
  allowedUserIds: ["user-1"],
};

const SUPABASE = { url: "http://supabase.internal", anonKey: "anon-key" };

function makeFetch(state: FakeState): typeof fetch {
  const impl = async function (input: Parameters<typeof fetch>[0], init: RequestInit = {}): Promise<Response> {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = String(init.method ?? "GET");
    const body = typeof init.body === "string" ? init.body : "";
    const headers = new Headers(init.headers);
    const authorization = headers.get("authorization") ?? "";
    state.calls.push({ url, method, body, authorization });

    if (url === "http://supabase.internal/auth/v1/user") {
      if (authorization !== "Bearer access-token" || headers.get("apikey") !== "anon-key") {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      const user: { [key: string]: unknown } = {
        email: state.userEmail,
        email_confirmed_at: state.userConfirmed ? "2026-01-01T00:00:00Z" : null,
      };
      if (state.userId !== null) user.id = state.userId;
      return jsonResponse(user);
    }

    if (!url.startsWith("https://mautic-mcp.internal/mcp/mautic-")) {
      return new Response("not found", { status: 404 });
    }
    if (authorization !== "Bearer mcp-shared-secret") {
      return new Response("unauthorized", { status: 401 });
    }
    if (method === "GET") {
      return new Response(null, { status: 405 });
    }

    const payload = JSON.parse(body) as {
      id?: number;
      method?: string;
      params?: { name?: string; arguments?: { [key: string]: unknown }; protocolVersion?: string };
    };
    if (payload.method === "initialize") {
      state.toolCalls.push("initialize");
      return jsonResponse({
        jsonrpc: "2.0",
        id: payload.id ?? null,
        result: {
          protocolVersion: payload.params?.protocolVersion ?? "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "fake", version: "1" },
        },
      });
    }
    if (payload.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (payload.method !== "tools/call") {
      return new Response("bad request", { status: 400 });
    }
    const name = payload.params?.name ?? "";
    const args = payload.params?.arguments ?? {};
    state.toolCalls.push(name);
    state.toolRequests.push({
      surface: url.endsWith("/mcp/mautic-read") ? "read" : "edit",
      name,
      arguments: args,
    });

    if (name === "search_contacts") {
      const result = state.searchPayload ?? { total: "1", contacts: { "7": { id: 7, email: "user@example.com" } } };
      return mcpResult(payload.id ?? null, "Found contacts:\n" + JSON.stringify(result));
    }
    if (name === "get_contact") {
      return mcpResult(payload.id ?? null, "Contact details:\n" + JSON.stringify({
        id: 7,
        email: state.userEmail,
        tags: state.tags,
        points: state.points,
      }));
    }
    if (name === "list_tags") {
      return mcpResult(payload.id ?? null, "Tags:\n" + JSON.stringify(state.tagListPayload));
    }
    if (name === "create_tag") {
      state.createdTags.push(String(args.tag ?? ""));
      return mcpResult(payload.id ?? null, "Tag created successfully");
    }
    if (name === "add_contact_tags") {
      if (state.failTagWrite) throw new Error("timeout");
      const tags = Array.isArray(args.tags)
        ? args.tags.filter(function (value: unknown): value is string { return typeof value === "string"; })
        : [];
      state.contactAdds.push(tags);
      state.tags = tags;
      return mcpResult(payload.id ?? null, "Tags added to contact successfully");
    }
    if (name === "add_contact_points") {
      state.pointPosts += 1;
      if (state.failPoints === "throw") throw new Error("timeout");
      if (state.failPoints === "noop") return mcpResult(payload.id ?? null, "Points accepted");
      state.points += Number(args.points ?? 0);
      return mcpResult(payload.id ?? null, "Points added to contact successfully");
    }
    return new Response("unknown tool", { status: 400 });
  };
  return impl as typeof fetch;
}

function makeService(state: FakeState, allowedUserIds = ["user-1"]): MauticContactActionService {
  return new MauticContactActionService({
    config: { ...MCP_CONFIG, allowedUserIds },
    supabase: SUPABASE,
    fetchImpl: makeFetch(state),
    timeoutMs: 1000,
    log: function () {},
  });
}

test("applies requested tags and additive points to the authenticated caller contact with readback", async function () {
  const state = newState();
  const result = await makeService(state).apply("access-token", { sub: "user-1" }, { tags: ["product-tag"], points: 5 });
  assert.equal(result.ok, true);
  assert.equal(result.outcome, "applied");
  assert.equal(result.contactId, 7);
  assert.equal(result.tags.status, "applied");
  assert.deepEqual(result.tags.existing, ["existing"]);
  assert.deepEqual(result.tags.added, ["product-tag"]);
  assert.deepEqual(result.tags.observed, ["existing", "product-tag"]);
  assert.equal(result.points.status, "applied");
  assert.equal(result.points.before, 10);
  assert.equal(result.points.observedAfter, 15);
  assert.equal(result.reconciliationRequired, false);
  assert.deepEqual(state.createdTags, ["product-tag"]);
  assert.deepEqual(state.contactAdds, [["existing", "product-tag"]]);
  assert.equal(state.pointPosts, 1);
  assert.equal(state.calls.some(function (call: RecordedCall) {
    return call.url === "https://mautic-mcp.internal/mcp/mautic-edit" && call.authorization === "Bearer mcp-shared-secret";
  }), true);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes("mcp-shared-secret"), false);
  assert.equal(serialized.includes("access-token"), false);
});

test("uses the exact scoped Mautic MCP tool names and argument schemas", async function () {
  const state = newState();
  const result = await makeService(state).apply("access-token", { sub: "user-1" }, { tags: ["product-tag"], points: 5 });
  assert.equal(result.outcome, "applied");
  assert.deepEqual(state.toolRequests, [
    { surface: "read", name: "search_contacts", arguments: { search: "email:user@example.com", limit: 2 } },
    { surface: "read", name: "get_contact", arguments: { id: 7 } },
    { surface: "edit", name: "list_tags", arguments: { limit: 200 } },
    { surface: "edit", name: "create_tag", arguments: { tag: "product-tag" } },
    { surface: "edit", name: "add_contact_tags", arguments: { contactId: 7, tags: ["existing", "product-tag"] } },
    { surface: "read", name: "get_contact", arguments: { id: 7 } },
    { surface: "edit", name: "add_contact_points", arguments: { contactId: 7, points: 5, eventName: "Zar i Szlif product action", actionName: "contact_action" } },
    { surface: "read", name: "get_contact", arguments: { id: 7 } },
  ]);
  const mcpCalls = state.calls.filter(function (call: RecordedCall) { return call.url.includes("/mcp/mautic-"); });
  assert.equal(mcpCalls.every(function (call: RecordedCall) { return call.authorization === "Bearer mcp-shared-secret"; }), true);
  assert.equal(state.calls.some(function (call: RecordedCall) {
    return call.url === "http://supabase.internal/auth/v1/user" && call.authorization === "Bearer access-token";
  }), true);
});

test("treats already-present tags as a no-op while preserving existing tags", async function () {
  const state = newState();
  state.tags = ["Existing", "product-tag"];
  const result = await makeService(state).apply("access-token", { sub: "user-1" }, { tags: ["PRODUCT-TAG"] });
  assert.equal(result.outcome, "applied");
  assert.deepEqual(result.tags.existing, ["Existing", "product-tag"]);
  assert.deepEqual(result.tags.added, []);
  assert.deepEqual(result.tags.observed, ["Existing", "product-tag"]);
  assert.deepEqual(state.contactAdds, []);
  assert.equal(state.toolRequests.some(function (tool: RecordedToolCall) { return tool.surface === "edit"; }), false);
  assert.equal(state.pointPosts, 0);
});

test("parses the native list_tags JSON map without recreating existing tag definitions", async function () {
  const state = newState();
  state.tags = ["Existing"];
  state.tagListPayload = {
    "1": { id: 1, tag: "VIP" },
    "2": { id: 2, tag: "Existing" },
  };
  const result = await makeService(state).apply("access-token", { sub: "user-1" }, { tags: ["VIP", "product-tag"] });
  assert.equal(result.outcome, "applied");
  assert.deepEqual(state.createdTags, ["product-tag"]);
  assert.deepEqual(state.contactAdds, [["Existing", "VIP", "product-tag"]]);
  assert.deepEqual(result.tags.observed, ["Existing", "VIP", "product-tag"]);
});

test("parses wrapped list_tags output with existing tag definitions", async function () {
  const state = newState();
  state.tags = ["existing"];
  state.tagListPayload = { total: 1, tags: { "1": { id: 1, tag: "VIP" } } };
  const result = await makeService(state).apply("access-token", { sub: "user-1" }, { tags: ["vip"] });
  assert.equal(result.outcome, "applied");
  assert.deepEqual(state.createdTags, []);
  assert.deepEqual(state.contactAdds, [["existing", "vip"]]);
});

test("fails closed when the Mautic MCP rejects the shared key", async function () {
  const state = newState();
  const service = new MauticContactActionService({
    config: { ...MCP_CONFIG, token: "wrong-secret", allowedUserIds: ["user-1"] },
    supabase: SUPABASE,
    fetchImpl: makeFetch(state),
    timeoutMs: 1000,
    log: function () {},
  });
  await assert.rejects(
    service.apply("access-token", { sub: "user-1" }, { tags: ["product-tag"], points: 5 }),
    MauticUpstreamError,
  );
  assert.equal(state.contactAdds.length, 0);
  assert.equal(state.pointPosts, 0);
});

test("denies users outside the fail-closed allowlist before any network call", async function () {
  const state = newState();
  await assert.rejects(
    makeService(state, ["other-user"]).apply("access-token", { sub: "user-1" }, { tags: ["product-tag"] }),
    MauticActionForbiddenError,
  );
  await assert.rejects(
    makeService(state, []).apply("access-token", { sub: "user-1" }, { tags: ["product-tag"] }),
    MauticActionForbiddenError,
  );
  assert.equal(state.calls.length, 0);
});

test("requires a confirmed Supabase email before any Mautic call", async function () {
  const state = newState();
  state.userConfirmed = false;
  await assert.rejects(
    makeService(state).apply("access-token", { sub: "user-1" }, { tags: ["product-tag"] }),
    MauticEmailConfirmationError,
  );
  assert.equal(state.calls.filter(function (call: RecordedCall) { return call.url.includes("/mcp/mautic-"); }).length, 0);
});

test("requires the Supabase user response id to match the authenticated subject before any Mautic call", async function () {
  for (const userId of [null, "user-2"]) {
    const state = newState();
    state.userId = userId;
    await assert.rejects(
      makeService(state).apply("access-token", { sub: "user-1" }, { tags: ["product-tag"] }),
      MauticEmailConfirmationError,
    );
    assert.equal(state.calls.filter(function (call: RecordedCall) { return call.url.includes("/mcp/mautic-"); }).length, 0);
  }
});

test("fails closed on missing, ambiguous or mismatched verified contact scope before any write", async function () {
  const missingState = newState();
  missingState.searchPayload = { total: "0", contacts: {} };
  await assert.rejects(
    makeService(missingState).apply("access-token", { sub: "user-1" }, { tags: ["product-tag"], points: 5 }),
    MauticContactNotFoundError,
  );
  assert.equal(missingState.calls.filter(function (call: RecordedCall) { return call.url.includes("/mcp/mautic-edit"); }).length, 0);

  const ambiguousState = newState();
  ambiguousState.searchPayload = {
    total: "2",
    contacts: {
      "7": { id: 7, email: "user@example.com" },
      "8": { id: 8, email: "user@example.com" },
    },
  };
  await assert.rejects(
    makeService(ambiguousState).apply("access-token", { sub: "user-1" }, { tags: ["product-tag"], points: 5 }),
    MauticContactAmbiguousError,
  );
  assert.equal(ambiguousState.calls.filter(function (call: RecordedCall) { return call.url.includes("/mcp/mautic-edit"); }).length, 0);

  const mismatchState = newState();
  mismatchState.searchPayload = { total: "1", contacts: { "9": { id: 9, email: "other@example.com" } } };
  await assert.rejects(
    makeService(mismatchState).apply("access-token", { sub: "user-1" }, { tags: ["product-tag"], points: 5 }),
    MauticContactAmbiguousError,
  );
  assert.equal(mismatchState.calls.filter(function (call: RecordedCall) { return call.url.includes("/mcp/mautic-edit"); }).length, 0);
});

test("returns an uncertain outcome on a points timeout without a second write", async function () {
  const state = newState();
  state.failPoints = "throw";
  const result = await makeService(state).apply("access-token", { sub: "user-1" }, { points: 5 });
  assert.equal(result.ok, false);
  assert.equal(result.outcome, "uncertain");
  assert.equal(result.reconciliationRequired, true);
  assert.equal(result.points.status, "uncertain");
  assert.equal(result.points.before, 10);
  assert.equal(state.pointPosts, 1);
  assert.equal(state.toolCalls.filter(function (name: string) { return name === "add_contact_points"; }).length, 1);
});

test("returns uncertain when points readback does not match the additive delta", async function () {
  const state = newState();
  state.failPoints = "noop";
  const result = await makeService(state).apply("access-token", { sub: "user-1" }, { points: 5 });
  assert.equal(result.ok, false);
  assert.equal(result.outcome, "uncertain");
  assert.equal(result.points.status, "uncertain");
  assert.equal(result.points.before, 10);
  assert.equal(result.points.observedAfter, 10);
  assert.equal(state.pointPosts, 1);
});

test("stops before points when the tag write outcome is ambiguous", async function () {
  const state = newState();
  state.failTagWrite = true;
  const result = await makeService(state).apply("access-token", { sub: "user-1" }, { tags: ["product-tag"], points: 5 });
  assert.equal(result.ok, false);
  assert.equal(result.outcome, "uncertain");
  assert.equal(result.tags.status, "uncertain");
  assert.equal(result.points.status, "not_attempted");
  assert.equal(result.reconciliationRequired, true);
  assert.equal(state.pointPosts, 0);
  assert.equal(state.toolCalls.filter(function (name: string) { return name === "add_contact_tags"; }).length, 1);
});
