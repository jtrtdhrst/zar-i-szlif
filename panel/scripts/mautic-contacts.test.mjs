import test from "node:test";
import assert from "node:assert/strict";
import {
  MAUTIC_CONTACTS_API,
  MauticContactsApiError,
  createMauticContactsClient,
} from "../src/mautic-contacts.js";
import { SUPABASE_SESSION_KEY } from "../public/auth/session.js";

function storage(token = "product-session") {
  const values = new Map([[SUPABASE_SESSION_KEY, JSON.stringify({
    access_token: token,
    expires_at: 4102444800,
    user: { id: "synthetic-user" },
  })]]);
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
}

test("Mautic client sends only the Product session and fixed contact/tag routes", async () => {
  const calls = [];
  const client = createMauticContactsClient({
    storage: storage(),
    api: MAUTIC_CONTACTS_API,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  await client.create({ email: "synthetic@example.test" });
  await client.update("17", { firstName: "Test" });
  await client.addTags(17, ["product-registered"]);
  assert.deepEqual(calls.map(({ url, init }) => [url, init.method]), [
    [`${MAUTIC_CONTACTS_API}/contacts`, "POST"],
    [`${MAUTIC_CONTACTS_API}/contacts/17`, "PATCH"],
    [`${MAUTIC_CONTACTS_API}/contacts/17/tags`, "POST"],
  ]);
  assert.ok(calls.every(({ init }) => init.headers.authorization === "Bearer product-session"));
  assert.deepEqual(JSON.parse(calls[2].init.body), { tags: ["product-registered"] });
  assert.equal(JSON.stringify(calls).includes("MAUTIC_MCP_TOKEN"), false);
});

test("Mautic client fails closed without a Product session and does not expose upstream details", async () => {
  const client = createMauticContactsClient({
    storage: { getItem: () => null },
    fetchImpl: async () => { throw new Error("must not fetch"); },
  });
  await assert.rejects(client.search(), (error) => error instanceof MauticContactsApiError && error.status === 401);

  const denied = createMauticContactsClient({
    storage: storage(),
    fetchImpl: async () => new Response(JSON.stringify({ error: "private upstream detail" }), { status: 403 }),
  });
  await assert.rejects(denied.search(), (error) => {
    assert.equal(error.message, "Tylko drużynowy może zarządzać kontaktami Mautic.");
    assert.equal(error.message.includes("private upstream detail"), false);
    return true;
  });
});
