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
  assert.match(dockerfile, /npm --prefix app run build/);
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
    sourceText.lastIndexOf("node web/scripts/build-static.mjs"),
    sourceText.lastIndexOf("npm --prefix app run build"),
  );
  assert.ok(mountAt > 0 && mountAt < buildAt, `${path} must mount the secret on the build step`);
}
