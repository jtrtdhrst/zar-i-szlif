// Process entry point. Fails closed on missing configuration: the service never
// starts without a Supabase URL, anon key and JWT secret.

import { ConfigError, loadConfig } from "./config.ts";
import { createLogger, type Logger } from "./logger.ts";
import { createAuthenticator, createJwksKeySet } from "./auth.ts";
import { createSprawnoscRepository } from "./supabase.ts";
import { createPersonalTaskRepository, createTaskService } from "./tasks.ts";
import { createTeamTaskRepository, createTeamTaskService } from "./team-tasks.ts";
import { createTeamService } from "./teams.ts";
import { createGoogleIntegrationService } from "./google-integrations.ts";
import { createMauticRegistrationService } from "./mautic-registration.ts";
import { createApp } from "./http.ts";

function start(): void {
  const config = (() => {
    try {
      return loadConfig();
    } catch (error) {
      const message = error instanceof ConfigError ? error.message : "invalid configuration";
      console.error(`[fatal] ${message}`);
      process.exit(1);
    }
  })();

  const logger: Logger = createLogger(config.logLevel);
  if (!process.env.MCP_PUBLIC_ORIGIN) {
    logger.warn("MCP_PUBLIC_ORIGIN is unset; using a loopback default that is wrong in production", {
      fallback: config.publicOrigin,
    });
  }
  if (process.env.SOURCE_COMMIT?.trim() && !config.sourceCommit) {
    // Never log the raw value: it is deployment input, not evidence.
    logger.warn("SOURCE_COMMIT is not an exact 40-hex Git commit; /__release.json will fail closed");
  }
  if (config.supabasePublicUrlSource === "fallback") {
    logger.warn(
      "SUPABASE_PUBLIC_URL is unset; advertising SUPABASE_URL as the auth server " +
        "(acceptable for local runs only — production refuses to start without it)",
      { advertised: config.supabasePublicUrl },
    );
  }

  const repository = createSprawnoscRepository({
    config: { url: config.supabaseUrl, anonKey: config.supabaseAnonKey },
  });
  const tasks = createTaskService(
    createPersonalTaskRepository({
      config: { url: config.supabaseUrl, anonKey: config.supabaseAnonKey },
    }),
  );
  const teamTasks = createTeamTaskService(
    createTeamTaskRepository({
      config: { url: config.supabaseUrl, anonKey: config.supabaseAnonKey },
    }),
  );
  const teams = createTeamService({
    config: { url: config.supabaseUrl, anonKey: config.supabaseAnonKey },
  });
  const googleIntegration = config.googleIntegration
    ? createGoogleIntegrationService({
        config: config.googleIntegration,
        supabase: { url: config.supabaseUrl, anonKey: config.supabaseAnonKey },
      })
    : undefined;
  const mauticRegistration = createMauticRegistrationService({
    enabled:
      process.env.MAUTIC_REGISTRATION_ENABLED === "true" ||
      process.env.MAUTIC_ONBOARDING_ENABLED === "true",
    webhookSecret: process.env.MAUTIC_WEBHOOK_SECRET?.trim() ?? "",
    mcpUrl:
      process.env.MAUTIC_MCP_URL?.trim() ||
      process.env.MANTIC_MCP_URL?.trim() ||
      "http://mantic-mcp-host-bridge:8090/mcp",
    mcpToken:
      process.env.MAUTIC_MCP_TOKEN?.trim() ||
      process.env.MANTIC_MCP_TOKEN?.trim() ||
      process.env.BRIDGE_TOKEN?.trim() ||
      "",
    supabaseUrl: config.supabaseUrl,
    supabaseAnonKey: config.supabaseAnonKey,
    drainBatchSize: Number(process.env.MAUTIC_REGISTRATION_DRAIN_BATCH_SIZE ?? "10") || 10,
  });
  const authenticate = createAuthenticator({
    secret: config.jwtSecret,
    issuer: config.jwtIssuer,
    legacyIssuer:
      config.jwtLegacyIssuer !== undefined && config.jwtLegacyIssuerUntil !== undefined
        ? { issuer: config.jwtLegacyIssuer, until: config.jwtLegacyIssuerUntil }
        : undefined,
    // Legacy HS256 and Supabase's asymmetric ES256 keys are both accepted
    // during the documented overlap; the JWKS endpoint is configuration, never
    // a URL taken from the token.
    jwks: createJwksKeySet(config.jwksUrl),
    oauth: {
      resourceAudience: config.resourceAudience,
      approvedClientIds: config.oauthClientIds,
    },
  });
  const app = createApp({
    config,
    logger,
    authenticate,
    repository,
    tasks,
    teamTasks,
    teams,
    googleIntegration,
    mauticRegistration,
  });

  app.listen(config.port, () => {
    logger.info("product host mcp listening", { port: config.port, origin: config.publicOrigin });
  });

  const shutdown = (signal: string) => {
    logger.info("shutting down", { signal });
    app.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

start();
