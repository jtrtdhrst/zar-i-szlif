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
};

test("mautic registration endpoint requires the shared secret", async () => {
  const service = createMauticRegistrationService({
    enabled: true,
    webhookSecret: "hook-secret",
    mcpUrl: "http://bridge/mcp",
    mcpToken: "bridge-token",
    fetchImpl: async () => new Response("{}", { status: 200 }),
  });
  const app = createApp({
    config,
    logger: createLogger("error"),
    authenticate: async () => ({ sub: "user", clientId: undefined }),
    repository: {} as never,
    tasks: {} as never,
    teams: {} as never,
    mauticRegistration: service,
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  const { port } = app.address() as AddressInfo;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/registration/mautic`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "INSERT", schema: "auth", table: "users", record: { email: "a@example.com", email_confirmed_at: "2026-01-01T00:00:00Z" } }),
    });
    assert.equal(response.status, 401);
  } finally {
    await new Promise<void>((resolve) => app.close(() => resolve()));
  }
});

test("mautic registration endpoint ignores unconfirmed users", async () => {
  const service = createMauticRegistrationService({
    enabled: true,
    webhookSecret: "hook-secret",
    mcpUrl: "http://bridge/mcp",
    mcpToken: "bridge-token",
    fetchImpl: async () => new Response("{}", { status: 200 }),
  });
  const app = createApp({
    config,
    logger: createLogger("error"),
    authenticate: async () => ({ sub: "user", clientId: undefined }),
    repository: {} as never,
    tasks: {} as never,
    teams: {} as never,
    mauticRegistration: service,
  });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
  const { port } = app.address() as AddressInfo;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/registration/mautic`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mautic-webhook-secret": "hook-secret" },
      body: JSON.stringify({ type: "INSERT", schema: "auth", table: "users", record: { email: "a@example.com" } }),
    });
    assert.equal(response.status, 202);
    const body = await response.json() as { queued: boolean; reason: string };
    assert.equal(body.queued, false);
    assert.equal(body.reason, "unconfirmed");
  } finally {
    await new Promise<void>((resolve) => app.close(() => resolve()));
  }
});
