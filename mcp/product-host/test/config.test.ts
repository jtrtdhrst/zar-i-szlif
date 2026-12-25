import test from "node:test";
import assert from "node:assert/strict";
import { ConfigError, loadConfig } from "../src/config.ts";

const baseEnv: NodeJS.ProcessEnv = {
  SUPABASE_URL: "http://api-gw-r2gnunvpkqwmuew1tupbf7lx:8000",
  SUPABASE_ANON_KEY: "anon-key-for-tests",
  SUPABASE_JWT_SECRET: "jwt-secret-for-tests",
};

test("local runs may fall back to SUPABASE_URL for the advertised auth server", () => {
  const config = loadConfig({ ...baseEnv });
  assert.equal(config.supabaseUrl, "http://api-gw-r2gnunvpkqwmuew1tupbf7lx:8000");
  assert.equal(config.supabasePublicUrl, config.supabaseUrl);
  assert.equal(config.supabasePublicUrlSource, "fallback");
});

test("SUPABASE_PUBLIC_URL separates the client-visible origin from the server URL", () => {
  const config = loadConfig({
    ...baseEnv,
    SUPABASE_PUBLIC_URL: "https://supabase-staging.51.89.174.58.sslip.io/",
  });
  assert.equal(config.supabaseUrl, "http://api-gw-r2gnunvpkqwmuew1tupbf7lx:8000");
  assert.equal(config.supabasePublicUrl, "https://supabase-staging.51.89.174.58.sslip.io");
  assert.equal(config.supabasePublicUrlSource, "explicit");
});

test("API_EXTERNAL_URL is honoured for self-hosted Supabase stacks", () => {
  const config = loadConfig({ ...baseEnv, API_EXTERNAL_URL: "https://api.example.test/" });
  assert.equal(config.supabasePublicUrl, "https://api.example.test");
  assert.equal(config.supabasePublicUrlSource, "explicit");
});

test("SUPABASE_PUBLIC_URL wins over API_EXTERNAL_URL", () => {
  const config = loadConfig({
    ...baseEnv,
    SUPABASE_PUBLIC_URL: "https://public.example.test",
    API_EXTERNAL_URL: "https://gateway.example.test",
  });
  assert.equal(config.supabasePublicUrl, "https://public.example.test");
});

test("production refuses to start without a client-visible Supabase origin", () => {
  assert.throws(
    () => loadConfig({ ...baseEnv, NODE_ENV: "production" }),
    (error: unknown) =>
      error instanceof ConfigError && /SUPABASE_PUBLIC_URL|API_EXTERNAL_URL/.test(error.message),
  );
  const config = loadConfig({
    ...baseEnv,
    NODE_ENV: "production",
    SUPABASE_PUBLIC_URL: "https://supabase.example.test",
  });
  assert.equal(config.supabasePublicUrlSource, "explicit");
});

test("malformed origins are rejected instead of advertised", () => {
  assert.throws(
    () => loadConfig({ ...baseEnv, SUPABASE_PUBLIC_URL: "api-gw:8000" }),
    (error: unknown) => error instanceof ConfigError,
  );
  assert.throws(
    () => loadConfig({ ...baseEnv, SUPABASE_URL: "not a url" }),
    (error: unknown) => error instanceof ConfigError && /SUPABASE_URL/.test(error.message),
  );
});

test("required secrets fail closed", () => {
  for (const key of ["SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_JWT_SECRET"]) {
    const env: NodeJS.ProcessEnv = { ...baseEnv };
    delete env[key];
    assert.throws(
      () => loadConfig(env),
      (error: unknown) => error instanceof ConfigError && error.message.includes(key),
      key,
    );
  }
});

test("defaults are loopback-only and documented", () => {
  const config = loadConfig({ ...baseEnv });
  assert.equal(config.port, 8080);
  assert.equal(config.publicOrigin, "http://127.0.0.1:8080");
  assert.equal(config.logLevel, "info");
  assert.equal(config.jwtIssuer, undefined);
  assert.equal(config.environment, "unknown", "an unset MCP_ENVIRONMENT must not be blank");
});

test("PRODUCT_WEB_ORIGIN is one exact origin with the Product Web default", () => {
  assert.equal(loadConfig({ ...baseEnv }).productWebOrigin, "https://panel.zariszlif.pl");
  assert.equal(
    loadConfig({ ...baseEnv, PRODUCT_WEB_ORIGIN: "  https://preview-panel.example.test/  " })
      .productWebOrigin,
    "https://preview-panel.example.test",
    "surrounding whitespace and a trailing slash normalize to the origin",
  );
  for (const value of [
    "https://panel.zariszlif.pl/app",
    "https://panel.zariszlif.pl?x=1",
    "https://panel.zariszlif.pl#top",
    "https://user:pass@panel.zariszlif.pl",
    "panel.zariszlif.pl",
    "ftp://panel.zariszlif.pl",
  ]) {
    assert.throws(
      () => loadConfig({ ...baseEnv, PRODUCT_WEB_ORIGIN: value }),
      (error: unknown) => error instanceof ConfigError && /PRODUCT_WEB_ORIGIN/.test(error.message),
      value,
    );
  }
});

test("MCP_ENVIRONMENT defaults to unknown when absent or blank", () => {
  assert.equal(loadConfig({ ...baseEnv }).environment, "unknown");
  for (const blank of ["", "   ", "\t\n"]) {
    assert.equal(loadConfig({ ...baseEnv, MCP_ENVIRONMENT: blank }).environment, "unknown", JSON.stringify(blank));
  }
});

test("MCP_ENVIRONMENT is reported verbatim after trimming", () => {
  assert.equal(loadConfig({ ...baseEnv, MCP_ENVIRONMENT: "staging" }).environment, "staging");
  assert.equal(loadConfig({ ...baseEnv, MCP_ENVIRONMENT: "  staging\n" }).environment, "staging");
  // Case is preserved: callers compare the label byte for byte.
  assert.equal(loadConfig({ ...baseEnv, MCP_ENVIRONMENT: " Production " }).environment, "Production");
  assert.equal(
    loadConfig({ ...baseEnv, MCP_ENVIRONMENT: "  " + "a".repeat(64) + "  " }).environment,
    "a".repeat(64),
    "surrounding whitespace must not count toward the length limit",
  );
});

test("team-task POC tools are opt-in and require the test environment label", () => {
  assert.equal(loadConfig({ ...baseEnv }).teamTasksPocEnabled, false);
  assert.equal(
    loadConfig({ ...baseEnv, MCP_ENVIRONMENT: "test", MCP_TEAM_TASKS_POC_ENABLED: "true" })
      .teamTasksPocEnabled,
    true,
  );
  assert.equal(
    loadConfig({ ...baseEnv, MCP_TEAM_TASKS_POC_ENABLED: "false" }).teamTasksPocEnabled,
    false,
  );
  assert.throws(
    () => loadConfig({ ...baseEnv, MCP_TEAM_TASKS_POC_ENABLED: "true" }),
    (error: unknown) => error instanceof ConfigError && /MCP_ENVIRONMENT=test/.test(error.message),
  );
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv,
        MCP_ENVIRONMENT: "test",
        MCP_TEAM_TASKS_POC_ENABLED: "yes",
      }),
    (error: unknown) => error instanceof ConfigError && /true or false/.test(error.message),
  );
});

test("SOURCE_COMMIT is optional and only an exact 40-hex commit is accepted", () => {
  const commit = "0123456789abcdef0123456789abcdef01234567";
  assert.equal(loadConfig({ ...baseEnv }).sourceCommit, null, "absent is not an error: the image deployment has none");
  assert.equal(loadConfig({ ...baseEnv, SOURCE_COMMIT: `  ${commit}\n` }).sourceCommit, commit);
  assert.equal(
    loadConfig({ ...baseEnv, SOURCE_COMMIT: commit.toUpperCase() }).sourceCommit,
    commit,
    "hex is case-insensitive on input but published canonically lowercase",
  );

  const rejected = [
    "",
    "   ",
    "not-a-commit",
    "e5880d5",
    commit.slice(0, 39),
    `${commit}0`,
    "z".repeat(40),
    `refs/heads/${commit}`,
  ];
  for (const value of rejected) {
    assert.equal(loadConfig({ ...baseEnv, SOURCE_COMMIT: value }).sourceCommit, null, JSON.stringify(value));
  }
});

test("an over-long MCP_ENVIRONMENT fails closed instead of being truncated", () => {
  assert.throws(
    () => loadConfig({ ...baseEnv, MCP_ENVIRONMENT: "a".repeat(65) }),
    (error: unknown) =>
      error instanceof ConfigError && /MCP_ENVIRONMENT/.test(error.message) && /64/.test(error.message),
  );
});

test("OAuth resource audience defaults to the MCP resource and is normalized", () => {
  assert.equal(
    loadConfig({ ...baseEnv }).resourceAudience,
    "http://127.0.0.1:8080/mcp",
    "the verifier and the published metadata must agree by default",
  );
  assert.equal(
    loadConfig({ ...baseEnv, MCP_PUBLIC_ORIGIN: "https://mcp.example.test" }).resourceAudience,
    "https://mcp.example.test/mcp",
  );
  assert.equal(
    loadConfig({ ...baseEnv, MCP_RESOURCE_AUDIENCE: " https://mcp.example.test/other/ " })
      .resourceAudience,
    "https://mcp.example.test/other",
  );
  assert.throws(
    () => loadConfig({ ...baseEnv, MCP_RESOURCE_AUDIENCE: "mcp.example.test/mcp" }),
    (error: unknown) =>
      error instanceof ConfigError && /MCP_RESOURCE_AUDIENCE/.test(error.message),
  );
});

test("the trusted JWKS URL defaults to Supabase Auth on the public origin", () => {
  assert.equal(
    loadConfig({ ...baseEnv }).jwksUrl,
    "http://api-gw-r2gnunvpkqwmuew1tupbf7lx:8000/auth/v1/.well-known/jwks.json",
  );
  assert.equal(
    loadConfig({ ...baseEnv, SUPABASE_PUBLIC_URL: "https://supabase.example.test/" }).jwksUrl,
    "https://supabase.example.test/auth/v1/.well-known/jwks.json",
    "the JWKS is resolved from the client-visible origin, like the advertised auth server",
  );
  assert.equal(
    loadConfig({ ...baseEnv, SUPABASE_JWKS_URL: " https://keys.example.test/jwks.json/ " }).jwksUrl,
    "https://keys.example.test/jwks.json",
  );
  assert.throws(
    () => loadConfig({ ...baseEnv, SUPABASE_JWKS_URL: "keys.example.test/jwks.json" }),
    (error: unknown) => error instanceof ConfigError && /SUPABASE_JWKS_URL/.test(error.message),
  );
});

test("approved OAuth client ids are parsed, deduplicated and empty by default", () => {
  assert.deepEqual(loadConfig({ ...baseEnv }).oauthClientIds, []);
  assert.deepEqual(
    loadConfig({ ...baseEnv, MCP_OAUTH_CLIENT_IDS: " client-a, client-b\nclient-a  " })
      .oauthClientIds,
    ["client-a", "client-b"],
  );
  for (const blank of ["", "   ", ",,"]) {
    assert.deepEqual(
      loadConfig({ ...baseEnv, MCP_OAUTH_CLIENT_IDS: blank }).oauthClientIds,
      [],
      JSON.stringify(blank),
    );
  }
});

const pinnedIssuer = "https://supabase-staging.example.test/auth/v1";
const cutoverEnv: NodeJS.ProcessEnv = {
  ...baseEnv,
  SUPABASE_JWT_ISSUER: pinnedIssuer,
  SUPABASE_JWT_LEGACY_ISSUER: "http://supabase-staging.example.test/",
  SUPABASE_JWT_LEGACY_ISSUER_UNTIL: "2026-12-21T16:00:00Z",
};

test("the legacy-issuer overlap is unset by default", () => {
  const config = loadConfig({ ...baseEnv });
  assert.equal(config.jwtLegacyIssuer, undefined);
  assert.equal(config.jwtLegacyIssuerUntil, undefined);
});

test("the legacy-issuer overlap parses to a normalized issuer and an absolute deadline", () => {
  const config = loadConfig(cutoverEnv);
  assert.equal(config.jwtIssuer, pinnedIssuer);
  assert.equal(config.jwtLegacyIssuer, "http://supabase-staging.example.test");
  assert.equal(config.jwtLegacyIssuerUntil, Date.parse("2026-12-21T16:00:00Z") / 1000);
  // Offset timestamps are the same instant.
  assert.equal(
    loadConfig({ ...cutoverEnv, SUPABASE_JWT_LEGACY_ISSUER_UNTIL: "2026-12-21T17:00:00+01:00" })
      .jwtLegacyIssuerUntil,
    Date.parse("2026-12-21T16:00:00Z") / 1000,
  );
});

test("an incomplete or ambiguous legacy-issuer overlap fails closed", () => {
  const cases: NodeJS.ProcessEnv[] = [
    { ...cutoverEnv, SUPABASE_JWT_LEGACY_ISSUER_UNTIL: "" },
    { ...cutoverEnv, SUPABASE_JWT_LEGACY_ISSUER: "" },
    (() => {
      const env = { ...cutoverEnv };
      delete env.SUPABASE_JWT_ISSUER;
      return env;
    })(),
    { ...cutoverEnv, SUPABASE_JWT_LEGACY_ISSUER: pinnedIssuer },
    { ...cutoverEnv, SUPABASE_JWT_LEGACY_ISSUER: "http://other-instance.example.test" },
    { ...cutoverEnv, SUPABASE_JWT_LEGACY_ISSUER: "not a url" },
    { ...cutoverEnv, SUPABASE_JWT_LEGACY_ISSUER_UNTIL: "tomorrow" },
    { ...cutoverEnv, SUPABASE_JWT_LEGACY_ISSUER_UNTIL: "2026-12-21 16:00:00" },
    { ...cutoverEnv, SUPABASE_JWT_LEGACY_ISSUER_UNTIL: "2026-13-21T16:00:00Z" },
  ];
  for (const env of cases) {
    assert.throws(
      () => loadConfig(env),
      (error: unknown) => error instanceof ConfigError,
      JSON.stringify(env),
    );
  }
});
