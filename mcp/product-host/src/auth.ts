// Supabase Auth access-token verification.
//
// The product MCP accepts exactly the JWT that the application already
// receives from Supabase Auth (email/password now, Google later). Verification
// is local and never trusts key material supplied by the caller:
//   - `alg` must be HS256 (the shared legacy secret) or ES256 (the configured
//     Supabase JWKS, resolved by `jose` with bounded caching and rotation),
//   - `none`, RS256 and every other algorithm are rejected,
//   - the signature is verified with the key for that algorithm,
//   - `aud` must contain `authenticated`,
//   - `exp`/`nbf` are enforced,
//   - `iss` is enforced only when the deployment pins SUPABASE_JWT_ISSUER,
//   - a token carrying `client_id` is an OAuth token and is accepted only
//     when that client is approved and `aud` names this exact MCP resource.
//
// The resource and client identity are read from the signed token only:
// nothing the caller sends alongside it (header, query, body) is proof. A
// token-supplied key URL (`jku`, `jwk`, …) is never followed; ES256 keys come
// from the configured Supabase JWKS.
//
// Nothing here logs, returns or stores the raw token.

import { createHmac, timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";

export type AuthFailureReason =
  | "missing_token"
  | "malformed_token"
  | "unsupported_algorithm"
  | "bad_signature"
  | "expired"
  | "not_yet_valid"
  | "wrong_audience"
  | "wrong_issuer"
  | "missing_subject"
  | "foreign_client"
  | "jwks_unavailable";

export class AuthError extends Error {
  readonly reason: AuthFailureReason;

  constructor(reason: AuthFailureReason, message: string) {
    super(message);
    this.name = "AuthError";
    this.reason = reason;
  }
}

export interface AuthenticatedActor {
  /** Supabase Auth `sub` — the stable user id used by the application. */
  sub: string;
  /** OAuth client that obtained the token; absent for first-party sessions. */
  clientId?: string;
}

/**
 * OAuth resource binding. Supabase OAuth access tokens carry `client_id`;
 * first-party browser sessions do not. A token with `client_id` is accepted
 * only when the client is explicitly approved AND the audience names this
 * exact MCP resource, so a token minted for another OAuth client or resource
 * cannot invoke Product tools.
 */
export interface OAuthResourceBinding {
  /** Exact resource identifier, e.g. `https://mcp.zariszlif.pl/mcp`. */
  resourceAudience: string;
  /** OAuth client ids approved to obtain tokens for this resource. */
  approvedClientIds: readonly string[];
}

export interface VerifyOptions {
  secret: string;
  issuer?: string | undefined;
  /**
   * Temporary, explicit overlap for a pinned-issuer cutover: the same Supabase
   * instance's previous issuer is accepted for first-party sessions (no
   * `client_id`) only while `now < until` (Unix seconds). OAuth client tokens
   * are never allowed under it. Unset means no allowance.
   */
  legacyIssuer?: { issuer: string; until: number } | undefined;
  /** Allowed clock skew in seconds. Defaults to 0. */
  clockToleranceSec?: number;
  /** Injectable clock (seconds since epoch) for deterministic tests. */
  now?: number;
  /**
   * When set, OAuth tokens (`client_id` present) must match it. When unset,
   * OAuth tokens are rejected: first-party sessions keep working unchanged.
   */
  oauth?: OAuthResourceBinding | undefined;
  /**
   * Trusted Supabase JWKS for ES256 tokens. When unset, ES256 is rejected and
   * only the legacy HS256 path is accepted.
   */
  jwks?: JWTVerifyGetKey | undefined;
}

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const REQUIRED_AUDIENCE = "authenticated";
const HMAC_ALGORITHM = "HS256";
const ECDSA_ALGORITHM = "ES256";

/**
 * Resolve ES256 keys from the configured Supabase JWKS.
 *
 * Bounded by design: `jose` caches the key set, refetches after at most ten
 * minutes and on an unknown `kid` (at most once per 30s cooldown), and aborts
 * a fetch after five seconds. A failed fetch rejects the token; it never
 * falls back to unverified claims or a key named by the token.
 */
export function createJwksKeySet(jwksUrl: string): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(jwksUrl), {
    timeoutDuration: 5_000,
    cooldownDuration: 30_000,
    cacheMaxAge: 10 * 60_000,
  });
}

function b64urlToBuffer(segment: string): Buffer {
  return Buffer.from(segment, "base64url");
}

function decodeJsonSegment(segment: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(b64urlToBuffer(segment).toString("utf8"));
  } catch {
    throw new AuthError("malformed_token", "token segment is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AuthError("malformed_token", "token segment is not a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Extract the token from an `Authorization` header. Only the `Bearer` scheme is
 * accepted; the token itself is returned to the caller and never logged here.
 */
export function extractBearerToken(header: string | undefined): string {
  if (!header) throw new AuthError("missing_token", "missing Authorization header");
  const match = /^Bearer[ ]+(\S+)$/i.exec(header.trim());
  if (!match?.[1]) throw new AuthError("missing_token", "Authorization header is not a Bearer token");
  return match[1];
}

/** Audience entries in their JWT forms: a string (space/comma separated) or an array. */
function audienceEntries(aud: unknown): string[] {
  if (typeof aud === "string") return aud.split(/[\s,]+/).filter(Boolean);
  if (Array.isArray(aud)) return aud.filter((entry): entry is string => typeof entry === "string");
  return [];
}

function audienceContains(aud: unknown, expected: string): boolean {
  return audienceEntries(aud).includes(expected);
}

function numericClaim(payload: Record<string, unknown>, key: string): number | undefined {
  const value = payload[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new AuthError("malformed_token", `claim ${key} is not a number`);
  }
  return value;
}

/** Map a `jose` failure onto the stable reasons this service logs. */
function mapJoseError(error: unknown): AuthError {
  if (error instanceof errors.JWTExpired) {
    return new AuthError("expired", "token is expired");
  }
  if (error instanceof errors.JWTClaimValidationFailed) {
    return error.claim === "nbf"
      ? new AuthError("not_yet_valid", "token is not valid yet")
      : new AuthError("malformed_token", "token claim validation failed");
  }
  if (error instanceof errors.JOSEAlgNotAllowed) {
    return new AuthError("unsupported_algorithm", "token algorithm is not allowed");
  }
  if (error instanceof errors.JWTInvalid || error instanceof errors.JWSInvalid) {
    return new AuthError("malformed_token", "token is malformed");
  }
  if (
    error instanceof errors.JWSSignatureVerificationFailed ||
    error instanceof errors.JWKSNoMatchingKey ||
    error instanceof errors.JWKSMultipleMatchingKeys
  ) {
    return new AuthError("bad_signature", "no trusted key verifies the token signature");
  }
  // Everything else reachable here comes from the remote key set: timeout,
  // non-200 response, unparseable JWKS or a failed fetch. Fail closed.
  return new AuthError("jwks_unavailable", "the trusted JWKS could not be used");
}

/** Verify an ES256 signature against the configured JWKS and return its claims. */
async function verifyEs256(token: string, options: VerifyOptions): Promise<Record<string, unknown>> {
  if (options.jwks === undefined) {
    throw new AuthError("unsupported_algorithm", "ES256 tokens are not enabled for this deployment");
  }
  try {
    const { payload } = await jwtVerify(token, options.jwks, {
      algorithms: [ECDSA_ALGORITHM],
      clockTolerance: options.clockToleranceSec ?? 0,
      ...(options.now === undefined ? {} : { currentDate: new Date(options.now * 1000) }),
    });
    return payload as Record<string, unknown>;
  } catch (error) {
    throw mapJoseError(error);
  }
}

/** Shared claim checks: identical for HS256 and ES256 tokens. */
function validateClaims(
  payload: Record<string, unknown>,
  options: VerifyOptions,
): AuthenticatedActor {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const tolerance = options.clockToleranceSec ?? 0;

  const exp = numericClaim(payload, "exp");
  if (exp === undefined) throw new AuthError("malformed_token", "token has no exp claim");
  if (exp + tolerance <= now) throw new AuthError("expired", "token is expired");

  const nbf = numericClaim(payload, "nbf");
  if (nbf !== undefined && nbf - tolerance > now) {
    throw new AuthError("not_yet_valid", "token is not valid yet");
  }

  if (!audienceContains(payload.aud, REQUIRED_AUDIENCE)) {
    throw new AuthError("wrong_audience", `token audience must contain ${REQUIRED_AUDIENCE}`);
  }

  if (options.issuer !== undefined) {
    const iss = payload.iss;
    const matchesPinned = typeof iss === "string" && iss.replace(/\/+$/, "") === options.issuer;
    // The overlap is first-party only: an OAuth token (client_id present) must
    // always match the pinned issuer, and the deadline is checked on every
    // request so the allowance closes even for an already-issued token.
    const matchesLegacy =
      !matchesPinned &&
      options.legacyIssuer !== undefined &&
      now < options.legacyIssuer.until &&
      payload.client_id === undefined &&
      typeof iss === "string" &&
      iss.replace(/\/+$/, "") === options.legacyIssuer.issuer;
    if (!matchesPinned && !matchesLegacy) {
      throw new AuthError("wrong_issuer", "token issuer does not match the pinned issuer");
    }
  }

  const sub = payload.sub;
  if (typeof sub !== "string" || sub.trim() === "") {
    throw new AuthError("missing_subject", "token has no subject");
  }

  // A `client_id` marks a Supabase OAuth token. First-party browser sessions
  // have none and keep their existing behaviour (including `/api/tasks`).
  const clientId = payload.client_id;
  if (clientId !== undefined) {
    if (typeof clientId !== "string" || clientId.trim() === "") {
      throw new AuthError("malformed_token", "claim client_id is not a non-empty string");
    }
    if (options.oauth === undefined) {
      throw new AuthError("foreign_client", "OAuth tokens are not enabled for this resource");
    }
    if (!options.oauth.approvedClientIds.includes(clientId)) {
      throw new AuthError("foreign_client", "token was issued for an unapproved OAuth client");
    }
    if (!audienceContains(payload.aud, options.oauth.resourceAudience)) {
      throw new AuthError("wrong_audience", "token audience does not include this MCP resource");
    }
  }

  return clientId === undefined ? { sub } : { sub, clientId };
}

/**
 * Verify a Supabase access token and return the authenticated actor.
 * Rejects with `AuthError` for every failure path.
 */
export async function verifyAccessToken(
  token: string,
  options: VerifyOptions,
): Promise<AuthenticatedActor> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new AuthError("malformed_token", "token must have three segments");
  const [encodedHeader, encodedPayload, encodedSignature] = parts as [string, string, string];
  if (!BASE64URL.test(encodedHeader)) throw new AuthError("malformed_token", "token header is not base64url");

  // The algorithm check comes before signature decoding so `alg: none` can
  // never be mistaken for a well-formed unsigned token.
  const header = decodeJsonSegment(encodedHeader);
  if (header.alg !== HMAC_ALGORITHM && header.alg !== ECDSA_ALGORITHM) {
    throw new AuthError("unsupported_algorithm", "only HS256 and ES256 tokens are accepted");
  }

  for (const segment of [encodedPayload, encodedSignature]) {
    if (!BASE64URL.test(segment)) throw new AuthError("malformed_token", "token segments must be base64url");
  }
  if (header.typ !== undefined && header.typ !== "JWT") {
    throw new AuthError("malformed_token", "unexpected token type");
  }

  let payload: Record<string, unknown>;
  if (header.alg === HMAC_ALGORITHM) {
    const expected = createHmac("sha256", options.secret)
      .update(`${encodedHeader}.${encodedPayload}`)
      .digest();
    const provided = b64urlToBuffer(encodedSignature);
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      throw new AuthError("bad_signature", "token signature does not match");
    }
    payload = decodeJsonSegment(encodedPayload);
  } else {
    payload = await verifyEs256(token, options);
  }

  return validateClaims(payload, options);
}

export interface Authenticator {
  /** Verify an `Authorization` header value. Rejects with `AuthError`. */
  (authorizationHeader: string | undefined): Promise<AuthenticatedActor>;
}

export function createAuthenticator(options: VerifyOptions): Authenticator {
  return (authorizationHeader) =>
    verifyAccessToken(extractBearerToken(authorizationHeader), options);
}
