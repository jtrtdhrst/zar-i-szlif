import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { SignJWT, type JWTVerifyGetKey, type JWK } from "jose";
import {
  AuthError,
  createAuthenticator,
  createJwksKeySet,
  extractBearerToken,
  verifyAccessToken,
  type AuthFailureReason,
} from "../src/auth.ts";
import {
  TEST_SECRET,
  TEST_USER_ID,
  generateEs256Key,
  localJwks,
  signEs256,
  signToken,
  validClaims,
  validToken,
} from "./helpers/jwt.ts";

const options = { secret: TEST_SECRET };

async function expectRejected(promise: Promise<unknown>, reason: AuthFailureReason): Promise<void> {
  await assert.rejects(
    promise,
    (error: unknown) => error instanceof AuthError && error.reason === reason,
    `expected AuthError(${reason})`,
  );
}

test("a valid Supabase access token yields the actor subject", async () => {
  const actor = await verifyAccessToken(validToken(), options);
  assert.equal(actor.sub, TEST_USER_ID);
});

test("accepts a token whose aud is an array containing authenticated", async () => {
  const token = signToken(validClaims({ aud: ["authenticated", "other"] }));
  assert.equal((await verifyAccessToken(token, options)).sub, TEST_USER_ID);
});

test("missing Authorization header is rejected as missing_token", () => {
  assert.throws(
    () => extractBearerToken(undefined),
    (error: unknown) => error instanceof AuthError && error.reason === "missing_token",
  );
  assert.throws(
    () => extractBearerToken("Basic abcdef"),
    (error: unknown) => error instanceof AuthError && error.reason === "missing_token",
  );
});

test("expired token is rejected", async () => {
  const now = Math.floor(Date.now() / 1000);
  const token = signToken(validClaims({ iat: now - 7200, exp: now - 60 }));
  await expectRejected(verifyAccessToken(token, options), "expired");
});

test("token without exp is rejected", async () => {
  const claims = validClaims();
  delete claims.exp;
  await expectRejected(verifyAccessToken(signToken(claims), options), "malformed_token");
});

test("bad signature is rejected", async () => {
  const token = signToken(validClaims(), { secret: "a-different-secret" });
  await expectRejected(verifyAccessToken(token, options), "bad_signature");
});

test("tampered payload is rejected", async () => {
  const [header, , signature] = validToken().split(".") as [string, string, string];
  const forgedPayload = Buffer.from(
    JSON.stringify(validClaims({ sub: "attacker-controlled-subject" })),
    "utf8",
  ).toString("base64url");
  const token = `${header}.${forgedPayload}.${signature}`;
  await expectRejected(verifyAccessToken(token, options), "bad_signature");
});

test("alg:none is rejected before signature handling", async () => {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(validClaims())).toString("base64url");
  for (const token of [`${header}.${payload}.`, `${header}.${payload}.anything`]) {
    await expectRejected(verifyAccessToken(token, options), "unsupported_algorithm");
  }
});

test("RS256 header is rejected", async () => {
  const token = signToken(validClaims(), { alg: "RS256" });
  await expectRejected(verifyAccessToken(token, options), "unsupported_algorithm");
});

test("wrong audience is rejected", async () => {
  const token = signToken(validClaims({ aud: "anon" }));
  await expectRejected(verifyAccessToken(token, options), "wrong_audience");
});

test("token without a subject is rejected", async () => {
  const token = signToken(validClaims({ sub: "" }));
  await expectRejected(verifyAccessToken(token, options), "missing_subject");
});

test("not-yet-valid token is rejected", async () => {
  const now = Math.floor(Date.now() / 1000);
  const token = signToken(validClaims({ nbf: now + 600 }));
  await expectRejected(verifyAccessToken(token, options), "not_yet_valid");
});

test("pinned issuer is enforced when configured", async () => {
  const strict = { secret: TEST_SECRET, issuer: "https://project.supabase.co/auth/v1" };
  await expectRejected(verifyAccessToken(validToken(), strict), "wrong_issuer");
  const token = signToken(validClaims({ iss: "https://project.supabase.co/auth/v1" }));
  assert.equal((await verifyAccessToken(token, strict)).sub, TEST_USER_ID);
});

test("a Supabase OAuth user token is accepted only with the exact issuer pin", async () => {
  // Shape of a GoTrue OAuth 2.1 session token: the Supabase issuer with the
  // /auth/v1 path, the authenticated audience and the user subject.
  const issuer = "https://supabase-staging.example.test/auth/v1";
  const token = signToken(validClaims({ iss: issuer, scope: "openid email profile" }));
  assert.equal((await verifyAccessToken(token, { secret: TEST_SECRET, issuer })).sub, TEST_USER_ID);

  // A trailing slash on the token's iss is normalized before comparison.
  const withSlash = signToken(validClaims({ iss: `${issuer}/` }));
  assert.equal((await verifyAccessToken(withSlash, { secret: TEST_SECRET, issuer })).sub, TEST_USER_ID);

  // The deployment readback shape (http, no /auth/v1) is not a Supabase token
  // issuer: pinning it would reject every genuine session.
  await expectRejected(
    verifyAccessToken(token, { secret: TEST_SECRET, issuer: "http://supabase-staging.example.test" }),
    "wrong_issuer",
  );
});

test("a bounded legacy-issuer overlap keeps first-party sessions alive across a cutover", async () => {
  const now = Math.floor(Date.now() / 1000);
  const issuer = "https://supabase-staging.example.test/auth/v1";
  const legacy = "http://supabase-staging.example.test";
  const cutover = {
    secret: TEST_SECRET,
    issuer,
    legacyIssuer: { issuer: legacy, until: now + 600 },
    now,
  };
  const oldSession = signToken(validClaims({ iss: legacy, exp: now + 3600 }));
  assert.equal((await verifyAccessToken(oldSession, cutover)).sub, TEST_USER_ID);

  // A trailing slash on the token's iss is normalized for the legacy value too.
  const withSlash = signToken(validClaims({ iss: `${legacy}/`, exp: now + 3600 }));
  assert.equal((await verifyAccessToken(withSlash, cutover)).sub, TEST_USER_ID);

  // The overlap is a deadline, not a grace period per token: at `until` it is closed.
  await expectRejected(
    verifyAccessToken(oldSession, { ...cutover, now: now + 600 }),
    "wrong_issuer",
  );
  await expectRejected(
    verifyAccessToken(oldSession, { ...cutover, now: now + 601 }),
    "wrong_issuer",
  );

  // A refreshed session carries the new issuer and keeps working after the deadline.
  const refreshed = signToken(validClaims({ iss: issuer, exp: now + 7200 }));
  assert.equal((await verifyAccessToken(refreshed, { ...cutover, now: now + 600 })).sub, TEST_USER_ID);
});

test("without the overlap configuration the old issuer is rejected exactly as before", async () => {
  const issuer = "https://supabase-staging.example.test/auth/v1";
  const token = signToken(validClaims({ iss: "http://supabase-staging.example.test" }));
  await expectRejected(verifyAccessToken(token, { secret: TEST_SECRET, issuer }), "wrong_issuer");
});

test("the legacy overlap never admits OAuth client tokens", async () => {
  const now = Math.floor(Date.now() / 1000);
  const issuer = "https://supabase-staging.example.test/auth/v1";
  const legacy = "http://supabase-staging.example.test";
  const overlap = { secret: TEST_SECRET, issuer, legacyIssuer: { issuer: legacy, until: now + 600 }, now };

  const oldOAuth = signToken(
    validClaims({
      iss: legacy,
      client_id: "approved-client",
      aud: ["authenticated", oauth.resourceAudience],
      exp: now + 3600,
    }),
  );
  await expectRejected(verifyAccessToken(oldOAuth, { ...overlap, oauth }), "wrong_issuer");

  // The same OAuth token under the pinned issuer is still accepted.
  const newOAuth = signToken(
    validClaims({
      iss: issuer,
      client_id: "approved-client",
      aud: ["authenticated", oauth.resourceAudience],
      exp: now + 3600,
    }),
  );
  assert.equal((await verifyAccessToken(newOAuth, { ...overlap, oauth })).clientId, "approved-client");
});

test("the legacy overlap does not bypass signature, audience or expiry checks", async () => {
  const now = Math.floor(Date.now() / 1000);
  const issuer = "https://supabase-staging.example.test/auth/v1";
  const legacy = "http://supabase-staging.example.test";
  const overlap = { secret: TEST_SECRET, issuer, legacyIssuer: { issuer: legacy, until: now + 600 }, now };

  await expectRejected(
    verifyAccessToken(signToken(validClaims({ iss: legacy }), { secret: "a-different-secret" }), overlap),
    "bad_signature",
  );
  await expectRejected(
    verifyAccessToken(signToken(validClaims({ iss: legacy, aud: "anon" })), overlap),
    "wrong_audience",
  );
  await expectRejected(
    verifyAccessToken(signToken(validClaims({ iss: legacy, iat: now - 7200, exp: now - 60 })), overlap),
    "expired",
  );
  await expectRejected(
    verifyAccessToken(signToken(validClaims({ iss: "https://attacker.example.test" })), overlap),
    "wrong_issuer",
  );
});

test("the legacy overlap applies to ES256 sessions from the trusted JWKS", async () => {
  const now = Math.floor(Date.now() / 1000);
  const key = await generateEs256Key("supabase-es256-a");
  const issuer = "https://supabase.example.test/auth/v1";
  const legacy = "http://supabase.example.test";
  const options = {
    secret: TEST_SECRET,
    jwks: localJwks(key.jwk),
    issuer,
    legacyIssuer: { issuer: legacy, until: now + 600 },
    now,
  };
  const oldSession = await signEs256(validClaims({ iss: legacy }), key);
  assert.equal((await verifyAccessToken(oldSession, options)).sub, TEST_USER_ID);
  await expectRejected(verifyAccessToken(oldSession, { ...options, now: now + 600 }), "wrong_issuer");

  const impostor = await generateEs256Key("supabase-es256-a");
  await expectRejected(
    verifyAccessToken(await signEs256(validClaims({ iss: legacy }), impostor), options),
    "bad_signature",
  );
});

test("malformed tokens are rejected without throwing anything else", async () => {
  for (const token of ["", "abc", "a.b", "a.b.c.d", "!!!.???.###"]) {
    await assert.rejects(verifyAccessToken(token, options), (error: unknown) => error instanceof AuthError, token);
  }
});

test("the authenticator maps a header to an actor and never echoes the token", async () => {
  const authenticate = createAuthenticator(options);
  const token = validToken();
  assert.equal((await authenticate(`Bearer ${token}`)).sub, TEST_USER_ID);

  await assert.rejects(authenticate(`Bearer ${signToken(validClaims({ exp: 1 }))}`), (error: unknown) => {
    assert.ok(error instanceof AuthError);
    assert.ok(!error.message.includes(token), "auth error leaked the token");
    assert.ok(!error.stack?.includes(token), "auth error stack leaked the token");
    return true;
  });
});

const oauth = {
  resourceAudience: "https://mcp.zariszlif.pl/mcp",
  approvedClientIds: ["approved-client"],
};

test("an approved OAuth client bound to this MCP resource is accepted", async () => {
  const token = signToken(
    validClaims({ client_id: "approved-client", aud: ["authenticated", oauth.resourceAudience] }),
  );
  const actor = await verifyAccessToken(token, { ...options, oauth });
  assert.equal(actor.sub, TEST_USER_ID);
  assert.equal(actor.clientId, "approved-client");
});

test("OAuth audience accepts the string and array JWT forms", async () => {
  for (const aud of [`authenticated ${oauth.resourceAudience}`, ["authenticated", oauth.resourceAudience]]) {
    const token = signToken(validClaims({ client_id: "approved-client", aud }));
    assert.equal((await verifyAccessToken(token, { ...options, oauth })).clientId, "approved-client");
  }
});

test("an OAuth token without this resource in aud is rejected", async () => {
  for (const aud of ["authenticated", ["authenticated", "https://mcp.zariszlif.pl/other"]]) {
    const token = signToken(validClaims({ client_id: "approved-client", aud }));
    await expectRejected(verifyAccessToken(token, { ...options, oauth }), "wrong_audience");
  }
});

test("a bare resource claim does not satisfy the audience binding", async () => {
  // RFC 8707 `resource` is a request parameter, not proof: only `aud` counts.
  const token = signToken(
    validClaims({ client_id: "approved-client", aud: "authenticated", resource: oauth.resourceAudience }),
  );
  await expectRejected(verifyAccessToken(token, { ...options, oauth }), "wrong_audience");
});

test("an OAuth token from a foreign client is rejected", async () => {
  const token = signToken(
    validClaims({ client_id: "another-client", aud: ["authenticated", oauth.resourceAudience] }),
  );
  await expectRejected(verifyAccessToken(token, { ...options, oauth }), "foreign_client");
});

test("OAuth tokens are rejected when no client is approved or binding is unset", async () => {
  const token = signToken(
    validClaims({ client_id: "approved-client", aud: ["authenticated", oauth.resourceAudience] }),
  );
  for (const oauthOverride of [{ ...oauth, approvedClientIds: [] }, undefined]) {
    await expectRejected(verifyAccessToken(token, { ...options, oauth: oauthOverride }), "foreign_client");
  }
});

test("a non-string client_id is malformed, not trusted", async () => {
  for (const client_id of [42, null, "", ["approved-client"]]) {
    const token = signToken(validClaims({ client_id, aud: ["authenticated", oauth.resourceAudience] }));
    await expectRejected(verifyAccessToken(token, { ...options, oauth }), "malformed_token");
  }
});

test("first-party sessions without client_id keep working and carry no clientId", async () => {
  for (const oauthOverride of [undefined, oauth]) {
    const actor = await verifyAccessToken(validToken(), { ...options, oauth: oauthOverride });
    assert.equal(actor.sub, TEST_USER_ID);
    assert.equal(actor.clientId, undefined);
  }
});

test("a Google-backed Supabase session is first-party in both signing modes", async () => {
  // GoTrue marks a Google sign-in in the provider metadata but sets no
  // client_id: it is the same kind of session as password or OTP, not an OAuth
  // client token, and must not be rejected by the OAuth binding.
  const issuer = "https://supabase-staging.example.test/auth/v1";
  const googleClaims = {
    iss: issuer,
    app_metadata: { provider: "google", providers: ["google"] },
    user_metadata: {
      iss: "https://accounts.google.com",
      email_verified: true,
      provider_id: "105555555555555555555",
    },
    identities: [{ provider: "google", identity_data: { email_verified: true } }],
    session_id: "3d2f4c5b-6a79-4081-92a3-b4c5d6e7f809",
    is_anonymous: false,
    aal: "aal1",
    amr: [{ method: "oauth", timestamp: 1766000000 }],
  };
  const googleOptions = { secret: TEST_SECRET, issuer, oauth };

  const hs = await verifyAccessToken(signToken(validClaims(googleClaims)), googleOptions);
  assert.deepEqual(hs, { sub: TEST_USER_ID });

  const key = await generateEs256Key("supabase-es256-google");
  const es = await verifyAccessToken(await signEs256(validClaims(googleClaims), key), {
    ...googleOptions,
    jwks: localJwks(key.jwk),
  });
  assert.deepEqual(es, { sub: TEST_USER_ID });
});

test("an OAuth token from Google-backed consent is the same user, bound to its client", async () => {
  // After the user signs in with Google at the consent page, the authorization
  // server issues a token for that same Supabase user (`sub`) whose
  // `client_id` identifies the approved MCP client.
  const googleMetadata = { provider: "google", providers: ["google"] };
  const firstParty = await verifyAccessToken(
    signToken(validClaims({ app_metadata: googleMetadata })),
    { ...options, oauth },
  );
  const consented = await verifyAccessToken(
    signToken(
      validClaims({
        app_metadata: googleMetadata,
        client_id: "approved-client",
        aud: ["authenticated", oauth.resourceAudience],
        scope: "openid email profile",
      }),
    ),
    { ...options, oauth },
  );

  assert.equal(consented.sub, firstParty.sub);
  assert.equal(firstParty.clientId, undefined);
  assert.equal(consented.clientId, "approved-client");
});

test("an expired OAuth token is rejected before binding is considered", async () => {
  const now = Math.floor(Date.now() / 1000);
  const token = signToken(
    validClaims({
      client_id: "approved-client",
      aud: ["authenticated", oauth.resourceAudience],
      iat: now - 7200,
      exp: now - 60,
    }),
  );
  await expectRejected(verifyAccessToken(token, { ...options, oauth }), "expired");
});

// --- ES256 (Supabase asymmetric signing) -----------------------------------

const esIssuer = "https://supabase.example.test/auth/v1";

test("an ES256 token signed by a trusted Supabase key is accepted", async () => {
  const key = await generateEs256Key("supabase-es256-a");
  const token = await signEs256(validClaims({ iss: esIssuer }), key);
  const actor = await verifyAccessToken(token, {
    secret: TEST_SECRET,
    issuer: esIssuer,
    jwks: localJwks(key.jwk),
  });
  assert.equal(actor.sub, TEST_USER_ID);
});

test("ES256 enforces the same OAuth client and resource binding as HS256", async () => {
  const key = await generateEs256Key("supabase-es256-a");
  const trusted = { secret: TEST_SECRET, jwks: localJwks(key.jwk) };

  const good = await signEs256(
    validClaims({ client_id: "approved-client", aud: ["authenticated", oauth.resourceAudience] }),
    key,
  );
  assert.equal((await verifyAccessToken(good, { ...trusted, oauth })).clientId, "approved-client");

  const foreign = await signEs256(
    validClaims({ client_id: "another-client", aud: ["authenticated", oauth.resourceAudience] }),
    key,
  );
  await expectRejected(verifyAccessToken(foreign, { ...trusted, oauth }), "foreign_client");

  const wrongResource = await signEs256(validClaims({ client_id: "approved-client" }), key);
  await expectRejected(verifyAccessToken(wrongResource, { ...trusted, oauth }), "wrong_audience");
});

test("ES256 signed by an untrusted key is rejected", async () => {
  const trusted = await generateEs256Key("supabase-es256-a");

  // Same kid as the trusted key but a different private key.
  const impostor = await generateEs256Key(trusted.jwk.kid ?? "supabase-es256-a");
  await expectRejected(
    verifyAccessToken(await signEs256(validClaims(), impostor), {
      secret: TEST_SECRET,
      jwks: localJwks(trusted.jwk),
    }),
    "bad_signature",
  );

  // A kid that is not published at all.
  const unknown = await generateEs256Key("not-published");
  await expectRejected(
    verifyAccessToken(await signEs256(validClaims(), unknown), {
      secret: TEST_SECRET,
      jwks: localJwks(trusted.jwk),
    }),
    "bad_signature",
  );
});

test("ES256 is rejected when no JWKS is configured", async () => {
  const key = await generateEs256Key("supabase-es256-a");
  await expectRejected(verifyAccessToken(await signEs256(validClaims(), key), options), "unsupported_algorithm");
});

test("algorithm confusion between HS256 and ES256 is rejected", async () => {
  const key = await generateEs256Key("supabase-es256-a");

  // ES256 signature relabelled as HS256: only the HMAC secret is used.
  const esToken = await signEs256(validClaims(), key);
  const [, esPayload, esSignature] = esToken.split(".") as [string, string, string];
  const hsHeader = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  await expectRejected(
    verifyAccessToken(`${hsHeader}.${esPayload}.${esSignature}`, {
      secret: TEST_SECRET,
      jwks: localJwks(key.jwk),
    }),
    "bad_signature",
  );

  // HS256 signature relabelled as ES256: jose verifies it as ECDSA against the JWKS.
  const [, hsPayload, hsSignature] = signToken(validClaims()).split(".") as [string, string, string];
  const esHeader = Buffer.from(
    JSON.stringify({ alg: "ES256", typ: "JWT", kid: key.jwk.kid }),
  ).toString("base64url");
  await expectRejected(
    verifyAccessToken(`${esHeader}.${hsPayload}.${hsSignature}`, {
      secret: TEST_SECRET,
      jwks: localJwks(key.jwk),
    }),
    "bad_signature",
  );
});

test("an ES256 token with bad claims is rejected like an HS256 token", async () => {
  const key = await generateEs256Key("supabase-es256-a");
  const trusted = { secret: TEST_SECRET, jwks: localJwks(key.jwk) };
  const now = Math.floor(Date.now() / 1000);

  const claims = validClaims();
  delete claims.exp;
  await expectRejected(verifyAccessToken(await signEs256(claims, key), trusted), "malformed_token");
  await expectRejected(
    verifyAccessToken(await signEs256(validClaims({ iat: now - 7200, exp: now - 60 }), key), trusted),
    "expired",
  );
  await expectRejected(
    verifyAccessToken(await signEs256(validClaims({ nbf: now + 600 }), key), trusted),
    "not_yet_valid",
  );
  await expectRejected(
    verifyAccessToken(await signEs256(validClaims({ aud: "anon" }), key), trusted),
    "wrong_audience",
  );
  await expectRejected(
    verifyAccessToken(await signEs256(validClaims({ sub: "" }), key), trusted),
    "missing_subject",
  );
  await expectRejected(
    verifyAccessToken(await signEs256(validClaims({ iss: esIssuer }), key), { ...trusted, issuer: "https://other.test/auth/v1" }),
    "wrong_issuer",
  );
});

test("an unavailable JWKS fails closed for ES256 while HS256 keeps working", async () => {
  const key = await generateEs256Key("supabase-es256-a");
  const unavailable: JWTVerifyGetKey = async () => {
    throw new Error("fetch failed");
  };
  await expectRejected(
    verifyAccessToken(await signEs256(validClaims(), key), { secret: TEST_SECRET, jwks: unavailable }),
    "jwks_unavailable",
  );
  assert.equal(
    (await verifyAccessToken(validToken(), { secret: TEST_SECRET, jwks: unavailable })).sub,
    TEST_USER_ID,
    "the legacy HS256 path must not depend on the JWKS",
  );
});

test("key rotation: a key published later is accepted without a restart", async () => {
  const first = await generateEs256Key("supabase-es256-a");
  const rotated = await generateEs256Key("supabase-es256-b");
  let published: JWK[] = [first.jwk];
  const rotatingJwks: JWTVerifyGetKey = (header, token) => localJwks(...published)(header, token);

  const token = await signEs256(validClaims(), rotated);
  await expectRejected(verifyAccessToken(token, { secret: TEST_SECRET, jwks: rotatingJwks }), "bad_signature");

  published = [first.jwk, rotated.jwk];
  assert.equal((await verifyAccessToken(token, { secret: TEST_SECRET, jwks: rotatingJwks })).sub, TEST_USER_ID);
});

test("a token-supplied key URL is never followed", async () => {
  const trusted = await generateEs256Key("supabase-es256-a");
  const attacker = await generateEs256Key("attacker-key");
  const token = await new SignJWT(validClaims())
    .setProtectedHeader({
      alg: "ES256",
      typ: "JWT",
      kid: attacker.jwk.kid,
      jku: "http://127.0.0.1:9/attacker-jwks.json",
    })
    .sign(attacker.privateKey);

  await expectRejected(verifyAccessToken(token, { secret: TEST_SECRET, jwks: localJwks(trusted.jwk) }), "bad_signature");
});

test("the remote JWKS is cached and an unknown kid does not cause a fetch storm", async () => {
  const first = await generateEs256Key("supabase-es256-a");
  const second = await generateEs256Key("supabase-es256-b");
  let requests = 0;
  const published: JWK[] = [first.jwk];
  const server = createServer((_req, res) => {
    requests += 1;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: published }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const jwks = createJwksKeySet(`http://127.0.0.1:${port}/auth/v1/.well-known/jwks.json`);
    const trusted = { secret: TEST_SECRET, jwks };

    const tokenA = await signEs256(validClaims(), first);
    await verifyAccessToken(tokenA, trusted);
    assert.equal(requests, 1);
    await verifyAccessToken(tokenA, trusted);
    assert.equal(requests, 1, "a known kid is served from the bounded cache");

    const tokenB = await signEs256(validClaims(), second);
    await expectRejected(verifyAccessToken(tokenB, trusted), "bad_signature");
    assert.equal(requests, 1, "an unknown kid does not refetch inside the 30s cooldown");
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
