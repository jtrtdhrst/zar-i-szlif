import assert from "node:assert/strict";

// Coolify 4.7.5 rewrites the build-context Dockerfile before building:
// it prefixes every RUN with BuildKit secret mounts for build-time variables
// and inserts ARG COOLIFY_BUILD_SECRETS_HASH after each FROM. Normalize only
// those generated additions so the repository contract stays checkable.
const COOLIFY_SECRET_MOUNT = String.raw`--mount=type=secret,id=[A-Za-z0-9_.-]+,env=[A-Za-z0-9_.-]+`;
const COOLIFY_INJECTED_RUN = new RegExp(
  String.raw`^(\s*RUN)((?:\s+${COOLIFY_SECRET_MOUNT})+)(?=\s|$)`,
);
const COOLIFY_BUILD_SECRETS_HASH = /^\s*ARG\s+COOLIFY_BUILD_SECRETS_HASH(?:=\S+)?\s*$/;

export function normalizeCoolifyDockerfile(sourceText) {
  return sourceText
    .split(/\r?\n/)
    .filter((line) => !COOLIFY_BUILD_SECRETS_HASH.test(line))
    .map((line) => line.replace(COOLIFY_INJECTED_RUN, "$1"))
    .join("\n");
}

export function assertProductWebBuildContract(sourceText) {
  const dockerfile = normalizeCoolifyDockerfile(sourceText);
  assert.match(dockerfile, /^COPY \. \.$/m);
  assert.match(dockerfile, /RUN npm ci --include=dev/);
  assert.match(dockerfile, /RUN npm run lint && npm run typecheck && npm test/);
  assert.match(dockerfile, /node scripts\/coolify-healthz-smoke\.mjs/);
  assert.match(dockerfile, /node panel\/scripts\/build-static\.mjs/);
}

export const PUBLIC_BUILD_SECRET_NAMES = [
  "PRODUCT_SUPABASE_URL",
  "PRODUCT_SUPABASE_PUBLISHABLE_KEY",
];

// Split a Dockerfile into logical instructions so multi-line RUN mounts are
// inspected as one command. Comments and blank lines are ignored.
function dockerfileInstructions(sourceText) {
  const instructions = [];
  let current = null;
  for (const rawLine of sourceText.split(/\r?\n/)) {
    if (!current) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      current = { text: rawLine };
    } else {
      current.text += `\n${rawLine}`;
    }
    if (!rawLine.trimEnd().endsWith("\\")) {
      instructions.push(current);
      current = null;
    }
  }
  if (current) instructions.push(current);
  return instructions;
}

// Coolify 4.7.5 injects secret mounts for build-time variables on RUN lines
// that do not already contain `--mount=type=secret`, and skips the rest. The
// resulting build command must still receive the public auth config as env.
export function assertCoolifyBuildSecretsReachBuild(
  sourceText,
  path = "Dockerfile",
  secretNames = PUBLIC_BUILD_SECRET_NAMES,
) {
  const instructions = dockerfileInstructions(sourceText).map((instruction) => {
    if (!/^RUN\b/.test(instruction.text) || instruction.text.includes("--mount=type=secret")) {
      return instruction;
    }
    const injected = secretNames
      .map((name) => `--mount=type=secret,id=${name},env=${name}`)
      .join(" ");
    return { text: instruction.text.replace(/^RUN\b/, `RUN ${injected}`) };
  });
  const build = instructions.find(({ text }) =>
    /npm --prefix app run build|node panel\/scripts\/build-static\.mjs/.test(text),
  );
  assert.ok(build, `${path} must contain the static web build step`);
  const mounts = new Map();
  for (const match of build.text.matchAll(
    /--mount=type=secret,id=([A-Za-z0-9_.-]+)((?:,[A-Za-z0-9_.-]+=[^\s\\"]+)*)/g,
  )) {
    const options = Object.fromEntries(
      match[2]
        .split(",")
        .filter(Boolean)
        .map((pair) => {
          const equals = pair.indexOf("=");
          return [pair.slice(0, equals), pair.slice(equals + 1)];
        }),
    );
    mounts.set(match[1], options);
  }
  for (const name of secretNames) {
    const mount = mounts.get(name);
    assert.ok(
      mount,
      `${path} build step must explicitly mount BuildKit secret ${name}; Coolify skips injection when the RUN already contains a secret mount`,
    );
    if (mount.env === name) continue;
    assert.equal(
      mount.env,
      `SECRET_${name}`,
      `${path} build step must expose secret ${name} as env ${name} or SECRET_${name}`,
    );
    assert.ok(
      build.text.includes(`\${SECRET_${name}:-\$${name}}`),
      `${path} build step must fall back to the ${name} build arg when the secret is absent`,
    );
  }
}

// The Plasmic project token grants read access to the published design, so it
// must travel as a temporary BuildKit secret. A Docker ARG or ENV would be
// retained in image history/provenance, and the rendered artifact must never
// carry it either. This check stays on the raw source, including for the
// pristine repository Dockerfile.
export function assertPlasmicTokenIsBuildKitSecret(sourceText, path = "Dockerfile") {
  assert.doesNotMatch(
    sourceText,
    /^(ARG|ENV) PRODUCT_PLASMIC_API_TOKEN(=|$)/m,
    `${path} must not declare the token`,
  );
  assert.match(sourceText, /--mount=type=secret,id=PRODUCT_PLASMIC_API_TOKEN/, path);
  assert.match(
    sourceText,
    /PRODUCT_PLASMIC_API_TOKEN_FILE=\/run\/secrets\/PRODUCT_PLASMIC_API_TOKEN/,
    path,
  );
  const mountAt = sourceText.indexOf("--mount=type=secret,id=PRODUCT_PLASMIC_API_TOKEN");
  const buildAt = Math.max(
    sourceText.lastIndexOf("node panel/scripts/build-static.mjs"),
    sourceText.lastIndexOf("npm --prefix app run build"),
  );
  assert.ok(mountAt > 0 && mountAt < buildAt, `${path} must mount the secret on the build step`);
}
