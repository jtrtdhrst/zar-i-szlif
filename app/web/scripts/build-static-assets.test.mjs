import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import "./personal-tasks.test.mjs";
import { PRODUCT_SUPABASE_ORIGIN, parseAuthConfig } from "../public/auth/session.js";
import {
  assertCoolifyBuildSecretsReachBuild,
  assertPlasmicTokenIsBuildKitSecret,
} from "../../../tests/dockerfile-contract.mjs";

const run = promisify(execFile);
const source = new URL("../public/", import.meta.url);
const output = new URL("../dist/", import.meta.url);
const generatedConfigs = new Set(["auth/config.json", "oauth/consent/config.json"]);

async function listPublicFiles(directory, prefix = "") {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...(await listPublicFiles(new URL(`${entry.name}/`, directory), relative)));
    } else {
      assert.ok(entry.isFile(), `Unexpected public asset type: ${relative}`);
      files.push(relative);
    }
  }
  return files;
}

test("static builder copies all other public files byte-for-byte", async () => {
  const files = await listPublicFiles(source);
  assert.ok(files.includes("kompas-logo.png"));
  assert.ok(files.includes("__delivery-e2e.json"));
  assert.ok(files.includes("oauth/consent/index.html"));
  assert.ok(files.includes("auth/index.html"));
  assert.ok(files.includes("auth/vendor/supabase-js-2.120.1.js"));
  for (const file of files) {
    if (generatedConfigs.has(file)) continue;
    const expected = await readFile(new URL(file, source));
    const actual = await readFile(new URL(file, output));
    assert.deepEqual(actual, expected, `Public asset not in dist: ${file}`);
  }
});

// The shared dist is built with whatever inputs the deploy provides, so this
// test must not assume empty ones: it accepts the fail-closed default or an
// already validated configuration, and rejects anything else (partial,
// secret, unexpected origin) even if the build that produced it was wrong.
// Boolean-only assertions with constant messages: a failure must never print
// the rendered configuration (which may carry the provisioned production
// values) into the build log.
test("generated auth configs are identical and either fail-closed or validated", async () => {
  const configs = [];
  for (const file of generatedConfigs) {
    configs.push(JSON.parse(await readFile(new URL(file, output), "utf8")));
  }
  const [auth, consent] = configs;
  assert.ok(
    auth.supabaseUrl === consent.supabaseUrl && auth.supabaseAnonKey === consent.supabaseAnonKey,
    "both pages must receive the same configuration"
  );
  if (auth.supabaseUrl === "" && auth.supabaseAnonKey === "") return;
  const parsed = parseAuthConfig(auth);
  assert.ok(
    parsed !== null && parsed.supabaseUrl === auth.supabaseUrl && parsed.supabaseAnonKey === auth.supabaseAnonKey,
    "the rendered configuration must be valid"
  );
});

test("native delivery marker is a valid public JSON artifact", async () => {
  const marker = JSON.parse(await readFile(new URL("__delivery-e2e.json", output), "utf8"));
  assert.equal(marker.check, "native-github-coolify-delivery");
  assert.equal(marker.repository, "jtrtdhrst/zar-i-szlif");
  assert.equal(marker.component, "product-web");
});

// The build input is deployment-specific: no token means the /auth fallback,
// a token means the published design. Both must be a complete document and
// neither may carry the project token into the artifact.
test("generated Plasmic panel login page is safe with or without the published design", async () => {
  const html = await readFile(new URL("panel-login/index.html", output), "utf8");
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /lang="pl"/);
  assert.doesNotMatch(html, /Kompas Zbiórek|Kompasu Zbiórek/u);
  assert.doesNotMatch(html, /PRODUCT_PLASMIC_API_TOKEN|x-plasmic-api-project-tokens/);
  if (html.includes("Panel użytkownika jest chwilowo niedostępny")) {
    assert.match(html, /<title>Panel użytkownika · Żar i Szlif<\/title>/);
    assert.match(html, /href="\/auth\/"/);
  }
  const index = await readFile(new URL("index.html", output), "utf8");
  assert.match(index, /<title>Żar i Szlif<\/title>/);
  assert.doesNotMatch(index, /Kompas Zbiórek|Kompasu Zbiórek|Kompas ma już dostęp|Kompas zapamiętuje/u);
  for (const page of ["auth/index.html", "oauth/consent/index.html"]) {
    const built = await readFile(new URL(page, output), "utf8");
    assert.match(built, /Żar i Szlif/);
    assert.doesNotMatch(built, /Kompas Zbiórek|Kompasu Zbiórek/u);
  }
});

test("concatenated application bundle is one parseable classic script", async () => {
  const html = await readFile(new URL("index.html", output), "utf8");
  const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1];
  assert.ok(script, "the build must inline one application script");
  assert.doesNotThrow(() => new Function(script));
});

// ---- Product Supabase public configuration build input ----------------------

const productEnv = ["PRODUCT_SUPABASE_URL", "PRODUCT_SUPABASE_PUBLISHABLE_KEY"];
const plasmicEnv = [
  "PRODUCT_PLASMIC_API_TOKEN",
  "PRODUCT_PLASMIC_API_TOKEN_FILE",
  "PRODUCT_PLASMIC_PROJECT_ID",
  "PRODUCT_PLASMIC_COMPONENT",
  "PRODUCT_PLASMIC_REVISION",
];

function fixtureJwt(payload) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "HS256", typ: "JWT" })}.${part(payload)}.signature`;
}

// Mirrors the Docker layout: cwd is the app root, web/ is its child and the
// shared registry is a sibling (../registry).
async function makeBuildWorkspace() {
  const workspace = await mkdtemp(join(tmpdir(), "product-web-config-"));
  await cp(fileURLToPath(new URL("../", import.meta.url)), join(workspace, "app/web"), {
    recursive: true,
    filter: (path) => !path.split(sep).includes("dist"),
  });
  await cp(fileURLToPath(new URL("../../../registry/kompas", import.meta.url)), join(workspace, "registry/kompas"), {
    recursive: true,
  });
  return workspace;
}

async function runBuild(workspace, fixture = {}) {
  const env = { ...process.env };
  for (const name of [...productEnv, ...plasmicEnv]) delete env[name];
  Object.assign(env, fixture);
  try {
    const { stdout, stderr } = await run(process.execPath, ["web/scripts/build-static.mjs"], {
      cwd: join(workspace, "app"),
      env,
    });
    return { code: 0, output: stdout + stderr };
  } catch (error) {
    return { code: error.code, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
}

async function readBuiltConfig(workspace) {
  const read = async (path) => JSON.parse(await readFile(join(workspace, "app/web/dist", path), "utf8"));
  return { auth: await read("auth/config.json"), consent: await read("oauth/consent/config.json") };
}

const emptyConfig = { supabaseUrl: "", supabaseAnonKey: "" };

test("build renders one validated public Supabase configuration to both pages", async (t) => {
  const workspace = await makeBuildWorkspace();
  t.after(() => rm(workspace, { recursive: true, force: true }));

  const inert = await runBuild(workspace);
  assert.equal(inert.code, 0, inert.output);
  assert.deepEqual(await readBuiltConfig(workspace), { auth: emptyConfig, consent: emptyConfig });

  const configured = await runBuild(workspace, {
    PRODUCT_SUPABASE_URL: `${PRODUCT_SUPABASE_ORIGIN}/`,
    PRODUCT_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_fixture",
  });
  assert.equal(configured.code, 0, configured.output);
  const expected = { supabaseUrl: PRODUCT_SUPABASE_ORIGIN, supabaseAnonKey: "sb_publishable_fixture" };
  assert.deepEqual(await readBuiltConfig(workspace), { auth: expected, consent: expected });
  assert.ok(existsSync(join(workspace, "app/web/dist/index.html")), "the app shell is still built");
  assert.ok(existsSync(join(workspace, "app/web/dist/oauth/consent/index.html")), "the consent page is still built");

  const loopback = await runBuild(workspace, {
    PRODUCT_SUPABASE_URL: "http://127.0.0.1:54321",
    PRODUCT_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_fixture",
  });
  assert.equal(loopback.code, 0, loopback.output);
  assert.equal((await readBuiltConfig(workspace)).auth.supabaseUrl, "http://127.0.0.1:54321");
});

test("build rejects partial, unsafe or secret configuration without leaking it", async (t) => {
  const workspace = await makeBuildWorkspace();
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const url = "https://fixture.supabase.test";
  const key = "sb_publishable_fixture";
  const cases = [
    ["missing key", { PRODUCT_SUPABASE_URL: url }],
    ["missing url", { PRODUCT_SUPABASE_PUBLISHABLE_KEY: key }],
    ["plain http origin", { PRODUCT_SUPABASE_URL: "http://fixture.supabase.test", PRODUCT_SUPABASE_PUBLISHABLE_KEY: key }],
    ["unexpected https origin", { PRODUCT_SUPABASE_URL: "https://fixture.supabase.test", PRODUCT_SUPABASE_PUBLISHABLE_KEY: key }],
    ["origin credentials", { PRODUCT_SUPABASE_URL: "https://user:pass@fixture.supabase.test", PRODUCT_SUPABASE_PUBLISHABLE_KEY: key }],
    ["invalid origin", { PRODUCT_SUPABASE_URL: "javascript:alert(1)", PRODUCT_SUPABASE_PUBLISHABLE_KEY: key }],
    ["secret key", { PRODUCT_SUPABASE_URL: url, PRODUCT_SUPABASE_PUBLISHABLE_KEY: "sb_secret_fixture" }],
    ["whitespace-prefixed secret key", { PRODUCT_SUPABASE_URL: url, PRODUCT_SUPABASE_PUBLISHABLE_KEY: "  sb_secret_fixture  " }],
    ["service-role key", { PRODUCT_SUPABASE_URL: url, PRODUCT_SUPABASE_PUBLISHABLE_KEY: fixtureJwt({ role: "service_role" }) }],
    ["malformed key", { PRODUCT_SUPABASE_URL: url, PRODUCT_SUPABASE_PUBLISHABLE_KEY: "arbitrary-string" }],
    ["blank key", { PRODUCT_SUPABASE_URL: url, PRODUCT_SUPABASE_PUBLISHABLE_KEY: "   " }],
  ];
  for (const [name, fixture] of cases) {
    const result = await runBuild(workspace, fixture);
    assert.notEqual(result.code, 0, `${name} must fail the build`);
    for (const raw of Object.values(fixture)) {
      const value = raw.trim();
      if (value === "") continue;
      assert.ok(!result.output.includes(value), `${name} leaked its input into the build output`);
    }
    assert.deepEqual(await readBuiltConfig(workspace), { auth: emptyConfig, consent: emptyConfig }, `${name} left a rendered config`);
  }
});

test("Docker build arguments for the public auth configuration are inert by default", async () => {
  const dockerfiles = ["../Dockerfile", "../../../ops/coolify/Dockerfile"];
  for (const path of dockerfiles) {
    const sourceText = await readFile(new URL(path, import.meta.url), "utf8");
    assert.match(sourceText, /^ARG PRODUCT_SUPABASE_URL=""$/m, path);
    assert.match(sourceText, /^ARG PRODUCT_SUPABASE_PUBLISHABLE_KEY=""$/m, path);
    assert.doesNotMatch(sourceText, /^ENV PRODUCT_SUPABASE_/m, `${path} must not persist the values into the image`);
    const buildAt = Math.max(
      sourceText.lastIndexOf("node web/scripts/build-static.mjs"),
      sourceText.lastIndexOf("npm --prefix app run build")
    );
    assert.ok(buildAt > 0, `${path} must run the static build`);
    assert.ok(sourceText.indexOf("ARG PRODUCT_SUPABASE_URL") < buildAt, `${path} must declare the arguments before the build`);
  }
});

// The Plasmic project token grants read access to the published design, so it
// must travel as a temporary BuildKit secret. A Docker ARG or ENV would be
// retained in image history/provenance, and the rendered artifact must never
// carry it either.
test("Coolify BuildKit secret mode still delivers public Supabase config to the build step", async () => {
  const dockerfiles = ["../Dockerfile", "../../../ops/coolify/Dockerfile"];
  for (const path of dockerfiles) {
    const sourceText = await readFile(new URL(path, import.meta.url), "utf8");
    assertCoolifyBuildSecretsReachBuild(sourceText, path);
    assert.match(
      sourceText,
      /--mount=type=secret,id=PRODUCT_PLASMIC_API_TOKEN/,
      `${path} must keep the Plasmic token secret mount`,
    );
  }

  // The web Dockerfile pins its BuildKit frontend; secret env mounts need 1.10+.
  const webDockerfile = await readFile(new URL("../Dockerfile", import.meta.url), "utf8");
  const syntax = /^# syntax=docker\/dockerfile:(\d+)\.(\d+)$/m.exec(webDockerfile);
  assert.ok(syntax, "../Dockerfile must pin a BuildKit frontend");
  assert.ok(
    Number(syntax[1]) > 1 || (Number(syntax[1]) === 1 && Number(syntax[2]) >= 10),
    "../Dockerfile frontend must support --mount=type=secret,env=",
  );
});

test("Coolify secret regression rejects a build step that relies on skipped injection", async () => {
  for (const path of ["../Dockerfile", "../../../ops/coolify/Dockerfile"]) {
    const sourceText = await readFile(new URL(path, import.meta.url), "utf8");
    const withoutSupabaseMounts = sourceText.replace(
      /^[ \t]*--mount=type=secret,id=PRODUCT_SUPABASE_[^\n]*\n/gm,
      "",
    );
    assert.notEqual(withoutSupabaseMounts, sourceText);
    assert.throws(
      () => assertCoolifyBuildSecretsReachBuild(withoutSupabaseMounts, `${path} (without explicit mounts)`),
      /must explicitly mount BuildKit secret PRODUCT_SUPABASE_URL/,
    );
    const wrongEnv = sourceText.replace(
      "env=SECRET_PRODUCT_SUPABASE_PUBLISHABLE_KEY",
      "env=PRODUCT_SUPABASE_KEY",
    );
    assert.notEqual(wrongEnv, sourceText);
    assert.throws(
      () => assertCoolifyBuildSecretsReachBuild(wrongEnv, `${path} (wrong env)`),
      /must expose secret PRODUCT_SUPABASE_PUBLISHABLE_KEY as env PRODUCT_SUPABASE_PUBLISHABLE_KEY or SECRET_PRODUCT_SUPABASE_PUBLISHABLE_KEY/,
    );
    const missingFallback = sourceText.replaceAll(
      "${SECRET_PRODUCT_SUPABASE_URL:-$PRODUCT_SUPABASE_URL}",
      "$SECRET_PRODUCT_SUPABASE_URL",
    );
    assert.notEqual(missingFallback, sourceText);
    assert.throws(
      () => assertCoolifyBuildSecretsReachBuild(missingFallback, `${path} (missing build-arg fallback)`),
      /must fall back to the PRODUCT_SUPABASE_URL build arg/,
    );
  }
});

test("the Plasmic project token is a BuildKit secret, never an ARG or ENV", async () => {
  const dockerfiles = ["../Dockerfile", "../../../ops/coolify/Dockerfile"];
  for (const path of dockerfiles) {
    const sourceText = await readFile(new URL(path, import.meta.url), "utf8");
    assertPlasmicTokenIsBuildKitSecret(sourceText, path);
  }
});

test("the Plasmic token contract tolerates Coolify injection but still rejects ARG/ENV tokens", async () => {
  const dockerfiles = ["../Dockerfile", "../../../ops/coolify/Dockerfile"];
  for (const path of dockerfiles) {
    const sourceText = await readFile(new URL(path, import.meta.url), "utf8");
    const injected = sourceText
      .replace(
        /^FROM (.+)$/gm,
        'FROM $1\nARG COOLIFY_BUILD_SECRETS_HASH="fixture-hash"',
      )
      .replace(
        /^RUN /gm,
        "RUN --mount=type=secret,id=PRODUCT_PLASMIC_API_TOKEN,env=PRODUCT_PLASMIC_API_TOKEN ",
      );
    assert.notEqual(injected, sourceText);
    assertPlasmicTokenIsBuildKitSecret(injected, `${path} (Coolify-injected)`);
    assert.throws(
      () => assertPlasmicTokenIsBuildKitSecret(`${injected}\nARG PRODUCT_PLASMIC_API_TOKEN=fixture`, path),
      /must not declare the token/,
    );
    assert.throws(
      () => assertPlasmicTokenIsBuildKitSecret(`${injected}\nENV PRODUCT_PLASMIC_API_TOKEN=fixture`, path),
      /must not declare the token/,
    );
  }
});
