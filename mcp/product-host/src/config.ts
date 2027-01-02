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

/**
 * Dedicated OAuth client for the optional Google Calendar integration.
 * Deliberately separate from Supabase sign-in and from the legacy MCP worker's
 * `GOOGLE_CLIENT_*` secrets: signing in never requests these scopes and this
 * client is only used after the user starts the integration from Product Web.
 */
export interface GoogleIntegrationConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** 32-byte AES-256-GCM key used for token and OAuth-state encryption. */
  tokenKey: Buffer;
}

export interface MauticContactActionConfig {
  baseUrl: string;
  token: string;
  allowedUserIds: string[];
}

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
   * Previous issuer of the same Supabase instance accepted only for
   * first-party sessions until `jwtLegacyIssuerUntil` (Unix seconds), so a
   * pinned-issuer cutover does not sign existing sessions out. Both are unset
   * by default; the allowance is closed after the deadline.
   */
  jwtLegacyIssuer: string | undefined;
  jwtLegacyIssuerUntil: number | undefined;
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
   * `production`, ...). It never selects data scope; the isolated POC opt-in
   * additionally requires the exact value `test`.
   */
  environment: string;
  /** Explicit opt-in for the isolated team-task POC; only enabled in a `test` environment. */
  teamTasksPocEnabled: boolean;
  logLevel: LogLevel;
  /**
   * Exact 40-hex Git commit this process was built from (`SOURCE_COMMIT`,
   * supplied by Coolify for Git-backed deployments), lowercased. `null` when
   * absent or malformed: `/__release.json` then fails closed instead of
   * publishing an unverified revision.
   */
  sourceCommit: string | null;
  /**
   * Optional per-user Google Calendar integration. Absent when none of
   * its environment variables are set; partial or malformed configuration
   * refuses to start instead of exposing a broken OAuth flow.
   */
  googleIntegration?: GoogleIntegrationConfig | undefined;
  mauticContactAction?: MauticContactActionConfig | undefined;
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
 * canary) can tell whether it reached staging or production. The team-task POC
 * opt-in additionally requires the exact label `test`.
 *
 * A value that is too long is a configuration error rather than a silent
 * truncation, because callers compare it for equality.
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

function parseTeamTasksPocEnabled(env: NodeJS.ProcessEnv, environment: string): boolean {
  const raw = env.MCP_TEAM_TASKS_POC_ENABLED?.trim();
  if (!raw || raw === "false") return false;
  if (raw !== "true") {
    throw new ConfigError("MCP_TEAM_TASKS_POC_ENABLED must be true or false");
  }
  if (environment !== "test") {
    throw new ConfigError("MCP_TEAM_TASKS_POC_ENABLED requires MCP_ENVIRONMENT=test");
  }
  return true;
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

/**
 * Temporary issuer-overlap configuration for a pinned-issuer cutover.
 *
 * Both variables must be set together, only alongside a pinned
 * `SUPABASE_JWT_ISSUER`, and the legacy issuer must be the same Supabase
 * instance (same host) as the pinned one. A deadline is an absolute RFC 3339
 * timestamp so it does not move with restarts; a past deadline is valid and
 * simply closes the allowance.
 */
function parseLegacyIssuer(
  env: NodeJS.ProcessEnv,
  primaryIssuer: string | undefined,
): { issuer: string | undefined; until: number | undefined } {
  const issuerRaw = env.SUPABASE_JWT_LEGACY_ISSUER?.trim();
  const untilRaw = env.SUPABASE_JWT_LEGACY_ISSUER_UNTIL?.trim();
  if (!issuerRaw && !untilRaw) return { issuer: undefined, until: undefined };
  if (!issuerRaw || !untilRaw) {
    throw new ConfigError(
      "SUPABASE_JWT_LEGACY_ISSUER and SUPABASE_JWT_LEGACY_ISSUER_UNTIL must be set together",
    );
  }
  if (primaryIssuer === undefined) {
    throw new ConfigError(
      "SUPABASE_JWT_LEGACY_ISSUER requires SUPABASE_JWT_ISSUER: without a pinned issuer there is nothing to migrate from",
    );
  }
  const issuer = stripTrailingSlash(parseHttpUrl("SUPABASE_JWT_LEGACY_ISSUER", issuerRaw));
  if (issuer === primaryIssuer) {
    throw new ConfigError("SUPABASE_JWT_LEGACY_ISSUER must differ from SUPABASE_JWT_ISSUER");
  }
  if (new URL(issuer).host !== new URL(primaryIssuer).host) {
    throw new ConfigError(
      "SUPABASE_JWT_LEGACY_ISSUER must name the same Supabase instance host as SUPABASE_JWT_ISSUER",
    );
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(untilRaw)) {
    throw new ConfigError(
      `SUPABASE_JWT_LEGACY_ISSUER_UNTIL must be an RFC 3339 timestamp, got ${untilRaw}`,
    );
  }
  const untilMs = Date.parse(untilRaw);
  if (!Number.isFinite(untilMs)) {
    throw new ConfigError(
      `SUPABASE_JWT_LEGACY_ISSUER_UNTIL must be an RFC 3339 timestamp, got ${untilRaw}`,
    );
  }
  return { issuer, until: Math.floor(untilMs / 1000) };
}

function parseGoogleTokenKey(raw: string): Buffer {
  const value = raw.trim();
  let key: Buffer | null = null;
  if (/^[0-9a-fA-F]{64}$/.test(value)) key = Buffer.from(value, "hex");
  else if (/^[A-Za-z0-9_-]{43}$/.test(value)) key = Buffer.from(value, "base64url");
  else if (/^[A-Za-z0-9+/]{43}=?$/.test(value)) key = Buffer.from(value, "base64");
  if (!key || key.length !== 32) {
    throw new ConfigError(
      "GOOGLE_INTEGRATION_TOKEN_KEY must encode exactly 32 bytes (base64url, base64 or 64 hex chars)",
    );
  }
  return key;
}

function parseGoogleRedirectUri(raw: string, productWebOrigin: string): string {
  const value = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigError(`GOOGLE_INTEGRATION_REDIRECT_URI must be an absolute URL, got ${value}`);
  }
  const loopback = parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !loopback) {
    throw new ConfigError("GOOGLE_INTEGRATION_REDIRECT_URI must use https (http only for loopback)");
  }
  if (parsed.username || parsed.password || parsed.hash || parsed.search) {
    throw new ConfigError("GOOGLE_INTEGRATION_REDIRECT_URI must not carry credentials, query or fragment");
  }
  if (
    parsed.origin !== productWebOrigin ||
    (parsed.pathname !== "/integrations/google/callback" &&
      parsed.pathname !== "/integrations/google/callback/")
  ) {
    throw new ConfigError(
      "GOOGLE_INTEGRATION_REDIRECT_URI must be the Product Web Google callback path on PRODUCT_WEB_ORIGIN",
    );
  }
  return parsed.href;
}

function parseGoogleIntegrationConfig(
  env: NodeJS.ProcessEnv,
  productWebOrigin: string,
): GoogleIntegrationConfig | undefined {
  const names = [
    "GOOGLE_INTEGRATION_CLIENT_ID",
    "GOOGLE_INTEGRATION_CLIENT_SECRET",
    "GOOGLE_INTEGRATION_TOKEN_KEY",
    "GOOGLE_INTEGRATION_REDIRECT_URI",
  ];
  if (!names.some((name) => env[name]?.trim())) return undefined;
  return {
    clientId: required(env, "GOOGLE_INTEGRATION_CLIENT_ID"),
    clientSecret: required(env, "GOOGLE_INTEGRATION_CLIENT_SECRET"),
    tokenKey: parseGoogleTokenKey(required(env, "GOOGLE_INTEGRATION_TOKEN_KEY")),
    redirectUri: parseGoogleRedirectUri(
      env.GOOGLE_INTEGRATION_REDIRECT_URI?.trim() ||
        `${productWebOrigin}/integrations/google/callback/`,
      productWebOrigin,
    ),
  };
}

function parseMauticAllowedUserIds(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen: string[] = [];
  for (const part of raw.split(",")) {
    const value = part.trim();
    if (value.length !== 0 && !seen.includes(value)) seen.push(value);
  }
  return seen;
}

function parseMauticContactActionConfig(env: NodeJS.ProcessEnv): MauticContactActionConfig | undefined {
  const rawUrl = (env.MAUTIC_MCP_URL ?? "").trim();
  const rawToken = (env.MAUTIC_MCP_TOKEN ?? "").trim();
  const rawAllowed = (env.MAUTIC_CONTACT_ACTION_ALLOWED_USER_IDS ?? "").trim();
  if (rawUrl.length === 0 && rawToken.length === 0) return undefined;
  if (rawUrl.length === 0 || rawToken.length === 0) {
    throw new ConfigError("MAUTIC_MCP_URL and MAUTIC_MCP_TOKEN must be set together");
  }
  const baseUrl = parseHttpUrl("MAUTIC_MCP_URL", stripTrailingSlash(rawUrl));
  if (Math.max(rawToken.length, 4096) !== 4096) {
    throw new ConfigError("MAUTIC_MCP_TOKEN must be a non-empty token of at most 4096 characters");
  }
  return {
    baseUrl,
    token: rawToken,
    allowedUserIds: parseMauticAllowedUserIds(rawAllowed),
  };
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
  const normalizedIssuer = jwtIssuer ? stripTrailingSlash(jwtIssuer) : undefined;
  const legacyIssuer = parseLegacyIssuer(env, normalizedIssuer);
  const publicSupabase = resolvePublicSupabaseUrl(env, supabaseUrl);
  const environment = parseEnvironment(env);

  return {
    port,
    publicOrigin,
    productWebOrigin,
    supabaseUrl,
    supabasePublicUrl: publicSupabase.url,
    supabasePublicUrlSource: publicSupabase.source,
    supabaseAnonKey: required(env, "SUPABASE_ANON_KEY"),
    jwtSecret: required(env, "SUPABASE_JWT_SECRET"),
    jwtIssuer: normalizedIssuer,
    jwtLegacyIssuer: legacyIssuer.issuer,
    jwtLegacyIssuerUntil: legacyIssuer.until,
    jwksUrl: parseJwksUrl(env, publicSupabase.url),
    resourceAudience: parseResourceAudience(env, publicOrigin),
    oauthClientIds: parseOAuthClientIds(env.MCP_OAUTH_CLIENT_IDS),
    environment,
    teamTasksPocEnabled: parseTeamTasksPocEnabled(env, environment),
    logLevel: parseLogLevel(env),
    sourceCommit: parseSourceCommit(env.SOURCE_COMMIT),
    googleIntegration: parseGoogleIntegrationConfig(env, productWebOrigin),
    mauticContactAction: parseMauticContactActionConfig(env),
  };
}