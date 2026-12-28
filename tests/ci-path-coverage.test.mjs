import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import {
  LANES,
  PROJECT_MAP,
  CANONICAL_REPO,
  classifyPath,
  coverage,
  projectCoverage,
  readProjectEnumeration,
  trackedPaths,
} from "../scripts/ci-path-coverage.mjs";
import {
  assertProductWebBuildContract,
  normalizeCoolifyDockerfile,
} from "./dockerfile-contract.mjs";

const workflow = readFileSync(
  new URL("../.github/workflows/product-ci.yml", import.meta.url),
  "utf8",
);
const packageJson = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);

test("current canonical GitHub owner and historical fixture alias are accepted, foreign denied", () => {
  for (const url of [
    "https://github.com/jtrtdhrst/zar-i-szlif",
    "https://github.com/jtrtdhrst/zar-i-szlif.git",
    "https://github.com/miloszspyrka-code/zar-i-szlif",
    "https://github.com/miloszspyrka-code/zar-i-szlif.git",
  ]) assert.equal(CANONICAL_REPO.test(url), true, url);
  for (const url of [
    "https://github.com/foreign-owner/zar-i-szlif.git",
    "https://github.com/jtrtdhrst/another-repo",
  ]) assert.equal(CANONICAL_REPO.test(url), false, url);
});

test("canonical repository matcher rejects malformed URL forms", () => {
  for (const url of [
    "http://github.com/jtrtdhrst/zar-i-szlif",
    "https://github.com/jtrtdhrst/zar-i-szlif/",
    "https://github.com/jtrtdhrst/zar-i-szlif.git/",
  ]) assert.equal(CANONICAL_REPO.test(url), false, url);
});

test("Product Web E2E validates canonical release source and rejects stale/foreign origins", () => {
  const e2e = readFileSync(
    new URL("../.github/workflows/product-web-production-e2e.yml", import.meta.url),
    "utf8",
  );
  assert.ok(e2e.includes('EXPECTED_REPO: jtrtdhrst/zar-i-szlif'));
  assert.ok(e2e.includes('assert release.get("commit")==os.environ["EXPECTED_SHA"]'));
  assert.ok(e2e.includes('assert release.get("source")==os.environ["EXPECTED_REPO"]'));
  assert.ok(!e2e.includes('assert release.get("source")=="zar-i-szlif/main"'));

  const canonical = "jtrtdhrst/zar-i-szlif";
  const releaseSourceMatches = (release) => release.source === canonical;
  assert.equal(releaseSourceMatches({ source: canonical }), true);
  for (const source of ["zar-i-szlif/main", "foreign-owner/zar-i-szlif", "", null]) {
    assert.equal(releaseSourceMatches({ source }), false, source);
  }
});

test("live Web exact-SHA E2E is scoped to the deployed artifact boundary, not CI-only or foreign source", () => {
  const e2e = readFileSync(
    new URL("../.github/workflows/product-web-production-e2e.yml", import.meta.url),
    "utf8",
  );
  const manifest = JSON.parse(
    readFileSync(new URL("../ops/coolify/product-web-watch-paths.json", import.meta.url), "utf8"),
  );
  const push = e2e.split("  workflow_dispatch:")[0];
  const e2ePaths = [...push.matchAll(/^      - '([^']+)'$/gm)].map(([, entry]) => entry);
  assert.deepEqual(
    e2ePaths,
    manifest.watch_paths,
    "production E2E push paths must equal the reviewed Coolify watch-path boundary",
  );
  assert.doesNotMatch(push, /^      - '!/m, "negations would hide watched paths");
  assert.match(e2e, /release\.get\("commit"\)==os\.environ\["EXPECTED_SHA"\]/);
  assert.match(e2e, /EXPECTED_SHA: \$\{\{ inputs\.expected_sha \|\| github\.sha \}\}/);
});

test("every tracked path has an explicit CI lane (no silent gap)", () => {
  const { unclassified } = coverage(trackedPaths());
  assert.deepEqual(unclassified, [], "uncovered tracked paths");
});

test("each deployable product root resolves to its own lane", () => {
  const expected = {
    "panel/src/static-app-v2.js": "frontend",
    "app/plugin/server.ts": "frontend",
    "app/cloudflare-worker/src/mcp.ts": "cloudflare",
    "app/mcp-worker/src/index.ts": "mcp",
    "www/landing/posthog.client.mjs": "www",
    "www/mcp/posthog.client.mjs": "www",
    "product/posthog.client.mjs": "www",
    "mcp/posthog.server.mjs": "www",
    "mcp/product-host/src/index.ts": "mcp-host",
    "mcp/product-host/Dockerfile": "mcp-host",
    "mcp/product-host/migrations/20261112_sprawnosci_catalog_fields.sql": "mcp-host",
    "app/website/next.config.js": "website",
  };
  for (const [path, lane] of Object.entries(expected)) {
    assert.equal(classifyPath(path), lane, path);
  }
});

test("runner admission changes trigger Product CI and use the code lane", () => {
  assert.equal(classifyPath("ops/ci/zis-product-runner-admission.sh"), "code");
  assert.ok(workflow.includes('      - "ops/ci/**"'));
});

test("every workflow change mapped to the code lane triggers Product CI", () => {
  assert.ok(
    workflow.includes('      - ".github/workflows/**"'),
    "workflow source is classified as code and must run the code lane",
  );
});

test("the host product MCP lane wins over the broad mcp/** rule", () => {
  assert.equal(classifyPath("mcp/product-host/src/http.ts"), "mcp-host");
  assert.equal(classifyPath("mcp/posthog.server.mjs"), "www");
  assert.equal(classifyPath("mcp/README.md"), "www");
  // The rule is path-prefix scoped: a sibling service must not inherit it.
  assert.equal(classifyPath("mcp/product-host-other/src/index.ts"), "www");
});

test("archived knowledge and scoped decisions have explicit non-release coverage", () => {
  assert.equal(classifyPath("docs/knowledge/paperclip-archive/wiki/concepts/onboarding.md"), "non-release");
  assert.equal(classifyPath("docs/decisions/0001-product-repository-owner.md"), "non-release");
  assert.equal(classifyPath(".repowise/decisions.yaml"), "non-release");
  assert.equal(classifyPath(".repowise/unknown.js"), null, "unknown generated file must remain uncovered");
});

test("an unknown new root fails closed instead of inheriting green CI", () => {
  for (const path of [
    "brand-new-service/src/index.ts",
    "supabase/migrations/001_init.sql",
    "app/new-surface/index.ts",
  ]) {
    assert.equal(classifyPath(path), null, path);
  }
});

test("Product CI runs validate:code, which composes every path lane", () => {
  assert.match(workflow, /npm run validate:code/);
  const code = packageJson.scripts["validate:code"];
  for (const [lane, script] of Object.entries(LANES)) {
    if (lane === "code" || lane === "frontend") continue;
    assert.match(code, new RegExp(`npm run ${script}`), `missing ${lane} lane`);
  }
});

test("validate:paths adds the frontend build on top of every lane", () => {
  assert.match(packageJson.scripts["validate:paths"], /npm run validate:frontend/);
  assert.match(packageJson.scripts["validate:frontend"], /node scripts\/validate-frontend\.mjs/);
});

test("product CI runs full validation only for reviewed main source", () => {
  // Malicious PRs must not control the workflow executed on a persistent runner.
  // Separate native CTO review + root-owned exact-head local CI precede merge.
  assert.doesNotMatch(workflow, /\n  pull_request(?:_target)?:/);
  assert.match(workflow, /on:\n  push:\n    branches: \[main\]/);
  assert.match(workflow, /  workflow_dispatch:/);
  assert.match(workflow, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /npm run validate:code/);
  assert.match(workflow, /Reject versionless container starts/);
});


test("Product CI isolates localhost tests from host services and excludes checkout credentials", () => {
  const ciDockerfile = readFileSync(
    new URL("../ops/coolify/Dockerfile.ci", import.meta.url),
    "utf8",
  );
  assert.match(workflow, /persist-credentials: false/);
  assert.doesNotMatch(workflow, /actions\/setup-node@/);
  assert.doesNotMatch(workflow, /run:\s*npm ci/);
  assert.doesNotMatch(workflow, /- name: Install locked dependencies/);
  assert.ok(workflow.includes('--tag "$CI_VALIDATION_TAG" ops/coolify'));
  assert.match(workflow, /--mount "type=bind,src=\$GITHUB_WORKSPACE,dst=\/source,readonly"/);
  assert.match(workflow, /docker run --rm --network none/);
  assert.match(workflow, /--cap-drop ALL --security-opt no-new-privileges/);
  assert.match(workflow, /--env npm_config_offline=true/);
  assert.match(ciDockerfile, /^FROM node:24-bookworm-slim$/m);
  assert.match(workflow, /--mount "type=volume,src=\$volume,dst=\/workspace"/);
  assert.match(ciDockerfile, /apt-get install[^\n]*git/);
  assert.match(workflow, /npm --prefix mcp\/product-host ci --no-audit --no-fund/);
  assert.match(ciDockerfile, /NPM_CONFIG_CACHE=\/workspace\/\.npm-cache/);
});

test("Product CI isolates Docker tags, canary names and logs per run and attempt", () => {
  assert.doesNotMatch(workflow, /CI_BUILD_TAG:/);
  assert.ok(workflow.includes('CI_VALIDATION_TAG: product-ci:${{ github.sha }}-${{ github.run_id }}-${{ github.run_attempt }}-validation'));
  assert.ok(workflow.includes('CI_VERIFIED_TAG: product-ci:${{ github.sha }}-${{ github.run_id }}-${{ github.run_attempt }}-verified'));
  assert.ok(workflow.includes('CI_CANARY_NAME: product-ci-release-check-${{ github.run_id }}-${{ github.run_attempt }}'));
  assert.ok(workflow.includes('"$CI_VERIFIED_TAG"'));
  assert.ok(workflow.includes('negative-release-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}.log'));
  assert.doesNotMatch(workflow, /--tag product-ci:(?:build|validation|verified)/);
  assert.doesNotMatch(workflow, /\n\s+product-ci:validation sh/);
});

test("the checked-in enumeration contains all 15 Paperclip projects", () => {
  const enumeration = readProjectEnumeration();
  assert.equal(enumeration.projectCount, 15);
  assert.equal(enumeration.projects.length, 15);
  assert.equal(new Set(enumeration.projects.map((project) => project.id)).size, 15);
  assert.equal(PROJECT_MAP.length, 15);
});

test("every Paperclip project is mapped to real roots and lanes (no uncovered project)", () => {
  const enumeration = readProjectEnumeration();
  const { issues } = projectCoverage(enumeration.projects, trackedPaths());
  assert.deepEqual(issues, []);
});

test("project mapping fails closed on drift (negative fixtures)", () => {
  const enumeration = readProjectEnumeration();
  const paths = trackedPaths();

  const unmapped = [
    ...enumeration.projects,
    { id: "00000000-0000-0000-0000-000000000000", name: "99 · New Project", repoUrl: null },
  ];
  assert.ok(
    projectCoverage(unmapped, paths).issues.some((issue) => /unmapped Paperclip project/.test(issue)),
  );

  const canonicalMarkedExternal = PROJECT_MAP.map((entry) =>
    entry.id === "291fecff-2f36-44bc-ba39-cae853f6e90c"
      ? { ...entry, external: true, roots: [], lanes: [] }
      : entry,
  );
  assert.ok(
    projectCoverage(enumeration.projects, paths, canonicalMarkedExternal).issues.some((issue) =>
      /cannot be marked external/.test(issue),
    ),
  );

  const laneDrift = PROJECT_MAP.map((entry) =>
    entry.id === "586450b2-f8b2-4dbf-bf49-6d6f7ef4d00c"
      ? { ...entry, lanes: ["frontend"] }
      : entry,
  );
  assert.ok(
    projectCoverage(enumeration.projects, paths, laneDrift).issues.some((issue) =>
      /lane mismatch/.test(issue),
    ),
  );

  const externalClaimsRoots = PROJECT_MAP.map((entry) =>
    entry.id === "74623e58-4aea-4f5e-9608-201fafb7ab02"
      ? { ...entry, roots: ["panel"], lanes: ["frontend"] }
      : entry,
  );
  assert.ok(
    projectCoverage(enumeration.projects, paths, externalClaimsRoots).issues.some((issue) =>
      /external project must not claim local roots/.test(issue),
    ),
  );
});

test("root .dockerignore excludes only the Coolify-injected non-source file", () => {
  const dockerignore = readFileSync(
    new URL("../.dockerignore", import.meta.url),
    "utf8",
  );
  const entries = dockerignore
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  assert.deepEqual(entries, ["docker-compose.yaml"]);
  assert.equal(classifyPath(".dockerignore"), "non-release");
});

test("Docker context without .git ignores the injected compose file but still fails closed", () => {
  const cwd = mkdtempSync(join(tmpdir(), "ci-coverage-"));
  try {
    writeFileSync(join(cwd, ".dockerignore"), "docker-compose.yaml\n");
    writeFileSync(join(cwd, "docker-compose.yaml"), "services: {}\n");
    writeFileSync(join(cwd, "README.md"), "# fixture\n");
    mkdirSync(join(cwd, "brand-new-service", "src"), { recursive: true });
    writeFileSync(join(cwd, "brand-new-service", "src", "index.ts"), "export {};\n");

    const paths = trackedPaths({ cwd });
    assert.ok(
      !paths.includes("docker-compose.yaml"),
      "provider-injected compose file leaked into tracked coverage",
    );
    const { unclassified } = coverage(paths);
    assert.deepEqual(unclassified, ["brand-new-service/src/index.ts"]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("Docker context with re-including negation stays fail-closed", () => {
  const cwd = mkdtempSync(join(tmpdir(), "ci-coverage-"));
  try {
    writeFileSync(join(cwd, ".dockerignore"), "vendor\n!vendor/keep.js\n");
    mkdirSync(join(cwd, "vendor"), { recursive: true });
    writeFileSync(join(cwd, "vendor", "keep.js"), "export {};\n");
    writeFileSync(join(cwd, "README.md"), "# fixture\n");

    // Docker re-includes vendor/keep.js after excluding vendor/, so the
    // fallback must not apply the overridden literal exclusion.
    const paths = trackedPaths({ cwd });
    assert.ok(
      paths.includes("vendor/keep.js"),
      "negation-reincluded source was hidden from coverage",
    );
    assert.deepEqual(coverage(paths).unclassified, ["vendor/keep.js"]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("Docker context with an unsupported glob applies no exclusions", () => {
  const cwd = mkdtempSync(join(tmpdir(), "ci-coverage-"));
  try {
    writeFileSync(join(cwd, ".dockerignore"), "docker-compose.yaml\n*.log\n");
    writeFileSync(join(cwd, "docker-compose.yaml"), "services: {}\n");
    writeFileSync(join(cwd, "debug.log"), "noise\n");
    writeFileSync(join(cwd, "README.md"), "# fixture\n");

    const paths = trackedPaths({ cwd });
    assert.ok(
      paths.includes("docker-compose.yaml"),
      "unsupported manifest must not apply any exclusion",
    );
    assert.deepEqual(coverage(paths).unclassified.sort(), ["debug.log", "docker-compose.yaml"]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("Product Web Coolify watch paths track artifact-producing build inputs, not validation-only or foreign sources", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../ops/coolify/product-web-watch-paths.json", import.meta.url), "utf8"),
  );
  const target = {
    application_uuid: "k0vwdsjazxguvgmh4qixjgxn",
    repository: "jtrtdhrst/zar-i-szlif",
    branch: "main",
  };
  const selects = (candidate) =>
    candidate.application_uuid === target.application_uuid &&
    candidate.repository === target.repository &&
    candidate.branch === target.branch;

  assert.equal(manifest.schema_version, 1);
  assert.deepEqual(manifest.observed_build, {
    source_sha: "f8d24d1938cc50f250fed6851f4dbf6b32fd6ccf",
    base_directory: "/",
    dockerfile_location: "/ops/coolify/Dockerfile",
    note: "Observed live build uses the repository-root context and this Dockerfile; it is not yet migrated to panel with named contexts. Watch paths cover inputs that change the served Web artifact or runtime image and the artifact-producing build steps (npm ci, the app workspace build, the plugin it compiles, and the runtime smoke); repository-wide validation sources and other Product service roots stay in protected Product CI.",
  });
  assert.deepEqual(
    {
      application_uuid: manifest.application_uuid,
      repository: manifest.repository,
      branch: manifest.branch,
    },
    target,
  );
  assert.equal(selects(manifest), true);
  assert.equal(selects({ ...manifest, application_uuid: "wrong-application" }), false);
  assert.equal(selects({ ...manifest, repository: "foreign-owner/zar-i-szlif" }), false);
  assert.equal(selects({ ...manifest, branch: "ci-approved" }), false);

  const expected = [
    "panel/**",
    "app/plugin/**",
    "app/package.json",
    "app/package-lock.json",
    "package.json",
    "package-lock.json",
    "scripts/install-git-hooks.mjs",
    "scripts/lint.mjs",
    "scripts/coolify-healthz-smoke.mjs",
    "registry/kompas/ui/kompas-button.js",
    "registry/kompas/components/brand-header.js",
    "registry/kompas/blocks/stage-checklist.js",
    "registry/kompas/shells/app-shell.js",
    "ops/coolify/Dockerfile",
    "ops/coolify/nginx.conf",
    "ops/coolify/40-release-provenance.sh",
    ".dockerignore",
  ];
  assert.deepEqual(manifest.watch_paths, expected);
  assert.equal(new Set(manifest.watch_paths).size, manifest.watch_paths.length, "watch paths must be unique");
  for (const entry of manifest.watch_paths) {
    if (!entry.endsWith("/**") && entry !== "scripts/install-git-hooks.mjs") {
      assert.ok(existsSync(new URL(`../${entry}`, import.meta.url)), `watched exact file is missing: ${entry}`);
    }
  }

  const matches = (path) =>
    manifest.watch_paths.reduce((included, entry) => {
      const excluded = entry.startsWith("!");
      const pattern = excluded ? entry.slice(1) : entry;
      const matchesPattern = pattern.endsWith("/**")
        ? path.startsWith(pattern.slice(0, -2))
        : path === pattern;
      return matchesPattern ? !excluded : included;
    }, false);

  // Source/runtime parity: the registry modules are exactly the ones the
  // static builder concatenates, and nothing else under registry/ is watched.
  const builder = readFileSync(new URL("../panel/scripts/build-static.mjs", import.meta.url), "utf8");
  const registryInputs = [...builder.matchAll(/['"](\.\.\/registry\/[^'"]+)['"]/g)]
    .map(([, input]) => posix.normalize(posix.join("app", input)));
  assert.deepEqual(new Set(registryInputs), new Set([
    "registry/kompas/ui/kompas-button.js",
    "registry/kompas/components/brand-header.js",
    "registry/kompas/blocks/stage-checklist.js",
    "registry/kompas/shells/app-shell.js",
  ]), "registry runtime closure changed; update watch paths and this test");
  assert.deepEqual(
    manifest.watch_paths.filter((entry) => entry.startsWith("registry/")),
    registryInputs,
  );

  const dockerfile = readFileSync(new URL("../ops/coolify/Dockerfile", import.meta.url), "utf8");
  const dockerConfigInputs = [...dockerfile.matchAll(/COPY ops\/coolify\/([^\s]+)/g)]
    .map(([, input]) => `ops/coolify/${input}`);
  assert.deepEqual(new Set(dockerConfigInputs), new Set([
    "ops/coolify/nginx.conf",
    "ops/coolify/40-release-provenance.sh",
  ]));
  assert.deepEqual(
    manifest.watch_paths.filter((entry) => entry.startsWith("ops/coolify/")),
    ["ops/coolify/Dockerfile", ...dockerConfigInputs],
  );

  // The app workspace build is an artifact-producing step of the image build:
  // app/package.json builds the static Web bundle and compiles app/plugin.
  // The plugin is also the runtime consumer of panel/dist, so both sides of
  // that shared contract must trigger the Web deployment.
  const appPackage = JSON.parse(readFileSync(new URL("../app/package.json", import.meta.url), "utf8"));
  assert.match(appPackage.scripts.build, /tsc -p plugin\/tsconfig\.json/);
  assert.equal(matches("app/plugin/index.ts"), true);
  assert.equal(matches("app/plugin/tsconfig.json"), true);
  assert.deepEqual(
    manifest.watch_paths.filter((entry) => entry === "panel/**" || (entry.startsWith("app/") && entry.endsWith("/**"))),
    ["panel/**", "app/plugin/**"],
    "only the Web application and its plugin may be watched; other app roots keep their own release scope",
  );

  for (const runtimePath of [
    "panel/src/static-app-v2.js",
    "panel/src/styles.css",
    "panel/public/kompas-logo.png",
    "panel/scripts/build-static.mjs",
    "panel/Dockerfile",
    "app/plugin/index.ts",
    "app/plugin/server.ts",
    "app/plugin/knowledge/pipeline.ts",
    "app/plugin/contract.test.mjs",
    "app/package.json",
    "app/package-lock.json",
    "scripts/install-git-hooks.mjs",
    "scripts/lint.mjs",
    "scripts/coolify-healthz-smoke.mjs",
    ...registryInputs,
    "ops/coolify/Dockerfile",
    "ops/coolify/nginx.conf",
    "ops/coolify/40-release-provenance.sh",
    "package.json",
    "package-lock.json",
    ".dockerignore",
  ]) assert.equal(matches(runtimePath), true, runtimePath);

  // Added/deleted Web and plugin files stay selected through the prefix
  // globs; exact entries select add/delete of a shared module; a rename is
  // evaluated by both its old and new path, so moving across a scope boundary
  // still triggers on the side that belongs to Web.
  const renameTriggers = (from, to) => matches(from) || matches(to);
  assert.equal(matches("panel/src/added-file.js"), true);
  assert.equal(matches("panel/src/deleted-file.js"), true);
  assert.equal(matches("panel/src/renamed-in.js"), true);
  assert.equal(matches("app/plugin/added-file.ts"), true);
  assert.equal(matches("app/plugin/deleted-file.ts"), true);
  assert.equal(renameTriggers("app/plugin/old.ts", "app/plugin/new.ts"), true);
  assert.equal(renameTriggers("app/plugin/moved-out.ts", "app/cloudflare-worker/moved-in.ts"), true);
  assert.equal(renameTriggers("app/cloudflare-worker/moved-out.ts", "app/plugin/moved-in.ts"), true);
  assert.equal(renameTriggers("app/cloudflare-worker/old.ts", "app/cloudflare-worker/new.ts"), false);
  assert.equal(matches("registry/kompas/ui/renamed-away.js"), false);
  assert.equal(matches("docs/renamed-out.js"), false);

  for (const nonRuntimePath of [
    ".github/workflows/product-ci.yml",
    ".github/workflows/product-build-root-verification.yml",
    ".github/workflows/unrelated-workflow.yml",
    "tests/ci-path-coverage.test.mjs",
    "tests/new-added.test.mjs",
    "tests/fixtures/paperclip-projects.json",
    "scripts/ci-path-coverage.mjs",
    "scripts/mascot-factory.mjs",
    "ops/service-build-roots.json",
    "ops/coolify/product-service-delivery.json",
    "ops/coolify/product-web-watch-paths.json",
    "ops/coolify/CI_GATED_RELEASE.md",
    "docs/ops/product-service-delivery.md",
    "ops/mascot-worker/mascot-factory-service.mjs",
    "mcp/product-host/Dockerfile",
    "mcp/README.md",
    "content/catalog.json",
    "product/manifest.json",
    "www/index.html",
    "app/cloudflare-worker/src/mcp.ts",
    "app/mcp-worker/src/index.ts",
    "app/website/.gitkeep",
    "registry/kompas/blocks/site-header.js",
    "registry/kompas/ui/kompas-badge.js",
    "README.md",
  ]) assert.equal(matches(nonRuntimePath), false, nonRuntimePath);

  assertProductWebBuildContract(dockerfile);
  assert.equal(packageJson.scripts.prepare, undefined);
  assert.equal(packageJson.scripts.lint, "node scripts/lint.mjs");
});

test("Product Web Dockerfile contract accepts Coolify BuildKit secret injection (fixture)", () => {
  const live = readFileSync(new URL("../ops/coolify/Dockerfile", import.meta.url), "utf8");
  const pristine = normalizeCoolifyDockerfile(live);
  assertProductWebBuildContract(pristine);
  assertProductWebBuildContract(live);

  const injected = pristine
    .replace(
      /^FROM (.+)$/gm,
      'FROM $1\nARG COOLIFY_BUILD_SECRETS_HASH="fixture-hash"',
    )
    .replace(
      /^RUN /gm,
      "RUN --mount=type=secret,id=PRODUCT_PLASMIC_API_TOKEN,env=PRODUCT_PLASMIC_API_TOKEN ",
    );
  assert.notEqual(injected, pristine);
  assert.equal(normalizeCoolifyDockerfile(injected), pristine);
  assertProductWebBuildContract(injected);

  const missingNpmCi = injected.replace(
    /RUN --mount=type=secret,\S+ npm ci --include=dev/,
    "RUN true",
  );
  assert.notEqual(missingNpmCi, injected);
  assert.throws(() => assertProductWebBuildContract(missingNpmCi), /npm ci --include=dev/);
});

test("the website lane fails closed on real source (fixture)", () => {
  const script = readFileSync(
    new URL("../scripts/validate-website.mjs", import.meta.url),
    "utf8",
  );
  assert.match(script, /ALLOWED = new Set\(\["app\/website\/\.gitkeep"\]\)/);
  assert.match(script, /process\.exit\(2\)/);
});
