// Runtime configuration. Every value comes from the environment so the same
// image can serve staging and production; nothing is baked into the build.

export const SERVICE_NAME = "zar-i-szlif-product-host-mcp";
export const SERVICE_VERSION = "0.2.0";

/**
 * Product Web origin allowed to call `/api/tasks` from a browser. A single
 * exact origin, never a wildcard or pattern; the deployment can override it.
 */
export const DEFAULT_PRODUCT_WEB_ORIGIN = "https://panel.zariszlif.pl";

/**
 * Canonical repository identity published by `/__release.json`, matching
 * Product Web. It names the repository, never a branch: the deployed ref can
 * be `ci-approved` or a migration branch while `main` points elsewhere.
 */
export const RELEASE_SOURCE = "jtrtdhrst/zar-i-szlif";

export type LogLevel = "debug" | "info" | "warn" | "error";

/** Where the client-visible Supabase origin came from. */
export type PublicSupabaseOriginSource = "explicit" | "fallback";

export interface Config {
  /** HTTP port. */
  port: number;
  /** Public origin of this service, without a trailing slash. */
  publicOrigin: string;
  /** Exact Product Web origin allowed to call `/api/tasks` cross-origin. */
  productWebOrigin: string;
  /** Supabase project URL used for server-side PostgREST calls. */
  supabaseUrl: string;
  /**
   * Client-visible Supabase origin, used for the auth server advertised in the
   * RFC 9728 metadata. In self-hosted Supabase this is often NOT the internal
   * service URL (`http://api-gw-…:8000`), which no MCP client can resolve.
   */
  supabasePublicUrl: string;
  /** Whether `supabasePublicUrl` came from configuration or from a fallback. */
  supabasePublicUrlSource: PublicSupabaseOriginSource;
  /** Supabase anon (publishable) key. Never the service-role key. */
  supabaseAnonKey: string;
  /** HS256 secret Supabase signs user access tokens with. */
  jwtSecret: string;
  /** Optional expected `iss` claim. */
  jwtIssuer: string | undefined;
  /**
   * Trusted Supabase JWKS endpoint used to verify ES256 access tokens during
   * the HS256 → ES256 overlap. Defaults to the standard Supabase Auth location
   * on the client-visible origin; it is never derived from a token.
   */
  jwksUrl: string;
  /**
   * Exact resource identifier OAuth tokens must be audience-bound to.
   * Defaults to `${publicOrigin}/mcp`, the resource published by the RFC 9728
   * metadata. First-party sessions (no `client_id`) are not required to carry it.
   */
  resourceAudience: string;
  /**
   * OAuth client ids approved to obtain tokens for this MCP. Empty by default:
   * no OAuth client is trusted until one is named explicitly.
   */
  oauthClientIds: string[];
  /**
   * Deployment environment reported in every tool response (`staging`,
   * `production`, ...). Purely informational: it is never used for routing or
   * data access, so a wrong value cannot widen what a caller can read.
   */
  environment: string;
  logLevel: LogLevel;
  /**
   * Exact 40-hex Git commit this process was built from (`SOURCE_COMMIT`,
   * supplied by Coolify for Git-backed deployments), lowercased. `null` when
   * absent or malformed: `/__release.json` then fails closed instead of
   * publishing an unverified revision.
   */
  sourceCommit: string | null;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const LOG_LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];

function required(env: NodeJS.ProcessEnv, key: string): string {
  const raw = env[key];
  const value = raw?.trim();
  if (!value) throw new ConfigError(`missing required environment variable ${key}`);
  return value;
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function parseHttpUrl(name: string, value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigError(`${name} must be an absolute URL, got ${value}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(`${name} must use http or https, got ${parsed.protocol}`);
  }
  return stripTrailingSlash(value);
}

/**
 * Parse an exact origin (`scheme://host[:port]`). Paths, queries, fragments and
 * embedded credentials are rejected: CORS compares the whole Origin header, so
 * a value with a path could never match and would silently disable the API.
 */
function parseOrigin(name: string, value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigError(`${name} must be an absolute origin, got ${value}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(`${name} must use http or https, got ${parsed.protocol}`);
  }
  if (
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    parsed.username ||
    parsed.password
  ) {
    throw new ConfigError(`${name} must be an origin without path, query, fragment or credentials, got ${value}`);
  }
  return parsed.origin;
}

function parsePort(env: NodeJS.ProcessEnv): number {
  const raw = env.PORT?.trim();
  if (!raw) return 8080;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(`PORT must be an integer between 1 and 65535, got ${raw}`);
  }
  return port;
}

/**
 * Validate the runtime Git revision.
 *
 * Only an exact 40-hex commit is accepted. A branch name, tag, short SHA or
 * any other value resolves to `null`, so the release endpoint can never
 * publish something that is not a commit. Hex is case-insensitive on input;
 * the published value is canonical lowercase.
 */
export function parseSourceCommit(raw: string | undefined): string | null {
  const value = raw?.trim() ?? "";
  if (!/^[0-9a-f]{40}$/i.test(value)) return null;
  return value.toLowerCase();
}

function parseLogLevel(env: NodeJS.ProcessEnv): LogLevel {
  const raw = env.LOG_LEVEL?.trim().toLowerCase();
  if (!raw) return "info";
  if (!LOG_LEVELS.includes(raw as LogLevel)) {
    throw new ConfigError(`LOG_LEVEL must be one of ${LOG_LEVELS.join(", ")}, got ${raw}`);
  }
  return raw as LogLevel;
}

/** Fallback reported when `MCP_ENVIRONMENT` is absent or blank. */
export const DEFAULT_ENVIRONMENT = "unknown";
/** Longest accepted `MCP_ENVIRONMENT` value. */
export const ENVIRONMENT_MAX_LENGTH = 64;

/**
 * Deployment environment echoed in tool responses, so a caller (or the release
 * canary) can tell whether it reached staging or production.
 *
 * Informational only — it selects no behaviour. A value that is too long is a
 * configuration error rather than a silent truncation, because callers compare
 * it for equality.
 */
function parseEnvironment(env: NodeJS.ProcessEnv): string {
  const raw = env.MCP_ENVIRONMENT?.trim();
  if (!raw) return DEFAULT_ENVIRONMENT;
  if (raw.length > ENVIRONMENT_MAX_LENGTH) {
    throw new ConfigError(
      `MCP_ENVIRONMENT must be at most ${ENVIRONMENT_MAX_LENGTH} characters, got ${raw.length}`,
    );
  }
  return raw;
}

/**
 * Resolve the client-visible Supabase origin.
 *
 * `SUPABASE_PUBLIC_URL` wins, then `API_EXTERNAL_URL` (the standard Supabase
 * self-hosted name for the public gateway). Falling back to `SUPABASE_URL` is a
 * local-development convenience only: in production the service must refuse to
 * start rather than advertise an internal host that no MCP client can resolve.
 */
function resolvePublicSupabaseUrl(
  env: NodeJS.ProcessEnv,
  supabaseUrl: string,
): { url: string; source: PublicSupabaseOriginSource } {
  const explicit = env.SUPABASE_PUBLIC_URL?.trim() || env.API_EXTERNAL_URL?.trim();
  if (explicit) {
    return {
      url: parseHttpUrl("SUPABASE_PUBLIC_URL", stripTrailingSlash(explicit)),
      source: "explicit",
    };
  }
  if (env.NODE_ENV === "production") {
    throw new ConfigError(
      "SUPABASE_PUBLIC_URL (or API_EXTERNAL_URL) is required in production: the RFC 9728 " +
        "metadata must advertise a Supabase origin that an MCP client can actually reach",
    );
  }
  return { url: supabaseUrl, source: "fallback" };
}

/**
 * OAuth client ids approved for this MCP, from a comma/whitespace separated
 * list. Empty (the default) trusts no OAuth client at all.
 */
export function parseOAuthClientIds(raw: string | undefined): string[] {
  if (!raw) return [];
  return [...new Set(raw.split(/[\s,]+/).filter(Boolean))];
}

/**
 * Resource audience OAuth tokens must be bound to. Defaults to the MCP
 * resource itself, so the metadata document and the verifier agree unless the
 * deployment deliberately overrides it.
 */
function parseResourceAudience(env: NodeJS.ProcessEnv, publicOrigin: string): string {
  const raw = env.MCP_RESOURCE_AUDIENCE?.trim();
  if (!raw) return `${publicOrigin}/mcp`;
  return parseHttpUrl("MCP_RESOURCE_AUDIENCE", stripTrailingSlash(raw));
}

/**
 * Trusted JWKS endpoint for ES256 tokens. Defaults to the standard Supabase
 * Auth location on the client-visible origin; a deployment may override it.
 * The value is configuration only: a token's `jku`/`jwk` header is never used.
 */
function parseJwksUrl(env: NodeJS.ProcessEnv, supabasePublicUrl: string): string {
  const raw = env.SUPABASE_JWKS_URL?.trim();
  if (!raw) return `${supabasePublicUrl}/auth/v1/.well-known/jwks.json`;
  return parseHttpUrl("SUPABASE_JWKS_URL", stripTrailingSlash(raw));
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = parsePort(env);
  const publicOrigin = parseHttpUrl(
    "MCP_PUBLIC_ORIGIN",
    stripTrailingSlash(env.MCP_PUBLIC_ORIGIN?.trim() || `http://127.0.0.1:${port}`),
  );
  const productWebOrigin = parseOrigin(
    "PRODUCT_WEB_ORIGIN",
    env.PRODUCT_WEB_ORIGIN?.trim() || DEFAULT_PRODUCT_WEB_ORIGIN,
  );
  const supabaseUrl = parseHttpUrl("SUPABASE_URL", stripTrailingSlash(required(env, "SUPABASE_URL")));
  const jwtIssuer = env.SUPABASE_JWT_ISSUER?.trim() || undefined;
  const publicSupabase = resolvePublicSupabaseUrl(env, supabaseUrl);

  return {
    port,
    publicOrigin,
    productWebOrigin,
    supabaseUrl,
    supabasePublicUrl: publicSupabase.url,
    supabasePublicUrlSource: publicSupabase.source,
    supabaseAnonKey: required(env, "SUPABASE_ANON_KEY"),
    jwtSecret: required(env, "SUPABASE_JWT_SECRET"),
    jwtIssuer: jwtIssuer ? stripTrailingSlash(jwtIssuer) : undefined,
    jwksUrl: parseJwksUrl(env, publicSupabase.url),
    resourceAudience: parseResourceAudience(env, publicOrigin),
    oauthClientIds: parseOAuthClientIds(env.MCP_OAUTH_CLIENT_IDS),
    environment: parseEnvironment(env),
    logLevel: parseLogLevel(env),
    sourceCommit: parseSourceCommit(env.SOURCE_COMMIT),
  };
}
