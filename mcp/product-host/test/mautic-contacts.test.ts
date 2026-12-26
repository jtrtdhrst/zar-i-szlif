import test from "node:test";
import assert from "node:assert/strict";
import {
  createMauticContactsService,
  MAUTIC_TOOLS,
  MauticDuplicateContactError,
  MauticUnavailableError,
} from "../src/mautic-contacts.ts";

test("Mautic service initializes MCP with server-only bearer and dispatches only the fixed tool", async () => {
  const requests: Array<{ body: Record<string, unknown>; authorization: string | null }> = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const headers = new Headers(init?.headers);
    requests.push({ body, authorization: headers.get("authorization") });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    const result = body.method === "initialize"
      ? {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "test", version: "1" },
        }
      : { content: [{ type: "text", text: "ok" }], isError: false };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const service = createMauticContactsService({ token: "server-only-test-token", fetchImpl });
  await service.addTags(42, ["product-registered"]);
  const call = requests.find((item) => item.body.method === "tools/call");
  assert.ok(call);
  assert.equal(call.authorization, "Bearer server-only-test-token");
  assert.deepEqual(call.body.params, {
    name: MAUTIC_TOOLS.addTags,
    arguments: { contactId: 42, tags: ["product-registered"] },
  });
});

test("Mautic service refuses an absent bearer before any upstream call", async () => {
  const service = createMauticContactsService({ fetchImpl: async () => {
    throw new Error("must not call upstream");
  } });
  await assert.rejects(service.search(), MauticUnavailableError);
});

test("Mautic contact create checks exact email first and refuses a duplicate", async () => {
  const toolNames: string[] = [];
  const fetchImpl: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    const result = body.method === "initialize"
      ? {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "test", version: "1" },
        }
      : (() => {
          const params = body.params as { name: string };
          toolNames.push(params.name);
          return { content: [{ type: "text", text: "Contact details: {\"id\":42}" }], isError: false };
        })();
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const service = createMauticContactsService({ token: "server-only-test-token", fetchImpl });
  await assert.rejects(
    service.create({ email: "synthetic@example.test" }),
    MauticDuplicateContactError,
  );
  assert.deepEqual(toolNames, [MAUTIC_TOOLS.get]);
});
