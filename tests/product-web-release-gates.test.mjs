import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const repo = resolve(import.meta.dirname, "..");
const workflow = readFileSync(join(repo, ".github/workflows/product-ci.yml"), "utf8");
const e2e = readFileSync(join(repo, ".github/workflows/product-web-production-e2e.yml"), "utf8");
const manifest = JSON.parse(
  readFileSync(join(repo, "ops/coolify/product-web-watch-paths.json"), "utf8"),
);

// Extract one workflow step's `run: |` script by step name.
function stepScript(source, stepName) {
  const lines = source.split("\n");
  const start = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);
  assert.notEqual(start, -1, `missing workflow step: ${stepName}`);
  const runAt = lines.findIndex((line, index) => index > start && /^ +run: \|$/.test(line));
  assert.notEqual(runAt, -1, `missing run script for ${stepName}`);
  const indent = lines[runAt].match(/^( +)run:/)[1].length;
  const script = [];
  for (let index = runAt + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === "") {
      script.push("");
      continue;
    }
    if (line.match(/^ */)[0].length <= indent) break;
    script.push(line.slice(indent + 2));
  }
  return script.join("\n");
}

test("production E2E push paths equal the reviewed Coolify watch-path boundary", () => {
  const push = e2e.split("  workflow_dispatch:")[0];
  const paths = [...push.matchAll(/^      - '([^']+)'$/gm)].map(([, entry]) => entry);
  assert.deepEqual(
    paths,
    manifest.watch_paths,
    "E2E push paths must equal ops/coolify/product-web-watch-paths.json",
  );

  const matches = (path) =>
    paths.some((entry) => (entry.endsWith("/**") ? path.startsWith(entry.slice(0, -2)) : path === entry));

  // Added, deleted and renamed paths: GitHub evaluates both sides of a rename,
  // so crossing the scope boundary in either direction must trigger.
  const renameTriggers = (from, to) => matches(from) || matches(to);
  assert.equal(matches("app/web/src/added-file.js"), true);
  assert.equal(matches("app/web/src/deleted-file.js"), true);
  assert.equal(renameTriggers("app/web/old.js", "docs/old.js"), true, "rename out of Web triggers");
  assert.equal(renameTriggers("docs/new.js", "app/web/new.js"), true, "rename into Web triggers");
  assert.equal(renameTriggers("app/plugin/old.ts", "app/plugin/new.ts"), true);
  assert.equal(
    renameTriggers("app/cloudflare-worker/old.ts", "app/plugin/new.ts"),
    true,
    "rename into a watched root triggers on the new side",
  );
  assert.equal(renameTriggers("docs/a.md", "docs/b.md"), false);
  assert.equal(matches("ops/coolify/40-release-provenance.sh"), true);
  assert.equal(matches("scripts/lint.mjs"), true);

  // Unrelated roots and delivery metadata must never start an exact-main check
  // that the merge could not have deployed.
  for (const path of [
    "content/catalog.json",
    "product/manifest.json",
    "www/index.html",
    "mcp/product-host/src/index.ts",
    "mcp/README.md",
    "app/cloudflare-worker/src/mcp.ts",
    "app/mcp-worker/src/index.ts",
    "app/website/.gitkeep",
    "tests/ci-path-coverage.test.mjs",
    "docs/ops/product-service-delivery.md",
    ".github/workflows/product-ci.yml",
    ".github/workflows/product-web-production-e2e.yml",
    "ops/mascot-worker/mascot-factory-service.mjs",
    "ops/service-build-roots.json",
    "ops/coolify/product-service-delivery.json",
    "ops/coolify/product-web-watch-paths.json",
    "ops/coolify/CI_GATED_RELEASE.md",
    "scripts/ci-path-coverage.mjs",
    "scripts/mascot-factory.mjs",
    "registry/kompas/blocks/site-header.js",
    "README.md",
  ]) {
    assert.equal(matches(path), false, path);
  }
});

test("manual dispatch can verify the actually deployed source SHA", () => {
  const dispatch = e2e.split("  workflow_dispatch:")[1];
  assert.match(dispatch, /^    inputs:$/m);
  assert.match(dispatch, /^      expected_sha:$/m);
  assert.match(dispatch, /^        required: false$/m);
  assert.match(e2e, /EXPECTED_SHA: \$\{\{ inputs\.expected_sha \|\| github\.sha \}\}/);
  assert.match(e2e, /\[\[ "\$EXPECTED_SHA" =~ \^\[a-f0-9\]\{40\}\$ \]\]/);
});

test("Web release canary asserts provenance only after bounded HTTP readiness", () => {
  const script = stepScript(workflow, "Verify source SHA is emitted by the real nginx entrypoint");
  const lines = script.split("\n");
  const runAt = lines.findIndex((line) => line.includes("docker run -d"));
  const healthAt = lines.findIndex((line) => line.includes("http://127.0.0.1/healthz"));
  const releaseAt = lines.findIndex((line) =>
    line.includes("/usr/share/nginx/html/__release.json"),
  );
  assert.notEqual(runAt, -1, "canary start is missing");
  assert.match(
    lines[runAt],
    /--network none .*--add-host supabase-staging\.51\.89\.174\.58\.sslip\.io:127\.0\.0\.1/,
    "isolated canary must use a deterministic local mapping for nginx startup DNS",
  );
  assert.notEqual(healthAt, -1, "HTTP readiness probe is missing");
  assert.notEqual(releaseAt, -1, "release provenance assertion is missing");
  assert.ok(runAt < healthAt, "the container must start before readiness is probed");
  assert.ok(
    healthAt < releaseAt,
    "release provenance must be asserted only after HTTP readiness (ZARI-571)",
  );

  assert.match(script, /for attempt in \$\(seq 1 \d+\)/, "readiness loop must be bounded");
  assert.match(
    script,
    /docker inspect --format '\{\{\.State\.Running\}\}' "\$name"/,
    "a crashed canary must fail fast instead of polling",
  );
  assert.match(script, /docker logs "\$name" >&2 \|\| true/, "failure must retain container logs");
  assert.match(script, /trap 'docker rm -f "\$name" >\/dev\/null 2>&1 \|\| true' EXIT/);
  assert.match(script, /if \[ "\$ready" -ne 1 \]; then/);
  assert.match(script, /exit 1/);

  const negative = stepScript(workflow, "Reject versionless container starts");
  assert.match(negative, /docker run --rm --network none/);
  assert.doesNotMatch(negative, /--add-host/, "negative startup must keep its original environment");
});

// The real nginx entrypoint writes __release.json before nginx listens. The
// stub below models exactly that ordering: the release file is unreadable
// until /healthz has answered, so an assert-first script fails like the
// original ZARI-571 CI run did.
const pythonAvailable = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;

test(
  "canary tolerates an entrypoint that publishes provenance after nginx readiness",
  { skip: pythonAvailable ? false : "python3 is not installed in this build environment" },
  () => {
    const script = stepScript(workflow, "Verify source SHA is emitted by the real nginx entrypoint");
    const dir = mkdtempSync(join(tmpdir(), "release-canary-"));
    const bin = join(dir, "bin");
    const state = join(dir, "state");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "docker"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'case "$1" in',
        "  run)",
        '    mkdir -p "$STUB_STATE"',
        '    echo 0 > "$STUB_STATE/health"',
        '    echo run >> "$STUB_STATE/order"',
        "    exit 0 ;;",
        "  inspect)",
        "    echo true",
        "    exit 0 ;;",
        "  exec)",
        "    shift",
        '    name="$1"',
        "    shift",
        '    if [ "$1" = sh ]; then',
        '      n=$(cat "$STUB_STATE/health")',
        "      n=$((n + 1))",
        '      echo "$n" > "$STUB_STATE/health"',
        '      echo health >> "$STUB_STATE/order"',
        '      [ "$n" -ge 3 ] && exit 0',
        "      exit 1",
        "    fi",
        '    if [ "$1" = cat ]; then',
        '      echo release >> "$STUB_STATE/order"',
        '      if [ "$(cat "$STUB_STATE/health")" -lt 3 ]; then',
        "        echo 'cat: /usr/share/nginx/html/__release.json: No such file or directory' >&2",
        "        exit 1",
        "      fi",
        '      printf \'{"commit":"%s","source":"jtrtdhrst/zar-i-szlif"}\\n\' "$GITHUB_SHA"',
        "      exit 0",
        "    fi ;;",
        "  logs)",
        "    echo 'nginx canary logs'",
        "    exit 0 ;;",
        "  rm)",
        '    echo removed > "$STUB_STATE/../removed"',
        "    exit 0 ;;",
        "esac",
        'echo "stub docker: unsupported: $*" >&2',
        "exit 1",
        "",
      ].join("\n"),
    );
    writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, "docker"), 0o755);
    chmodSync(join(bin, "sleep"), 0o755);

    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      STUB_STATE: state,
      GITHUB_SHA: "a".repeat(40),
      CI_VERIFIED_TAG: "product-ci:test-verified",
      CI_CANARY_NAME: "product-ci-release-check-test",
    };
    try {
      const run = spawnSync("bash", ["-c", script], { cwd: repo, env, encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      const order = readFileSync(join(state, "order"), "utf8").trim().split("\n");
      assert.ok(order.includes("release"), "release provenance was never asserted");
      assert.ok(
        order.lastIndexOf("health") < order.indexOf("release"),
        "release provenance was asserted before HTTP readiness",
      );
      assert.equal(existsSync(join(dir, "removed")), true, "canary cleanup must run on exit");

      // Negative control: the pre-fix assert-first ordering must fail against
      // the same fixture, proving this test detects the race.
      rmSync(state, { recursive: true, force: true });
      const legacy = [
        "set -euo pipefail",
        'name="$CI_CANARY_NAME"',
        "trap 'docker rm -f \"$name\" >/dev/null 2>&1 || true' EXIT",
        'docker run -d --name "$name" --network none "$CI_VERIFIED_TAG"',
        'docker exec "$name" cat /usr/share/nginx/html/__release.json | python3 -c \'import json,os,sys; x=json.load(sys.stdin); assert x["commit"]==os.environ["GITHUB_SHA"]\'',
      ].join("\n");
      const legacyRun = spawnSync("bash", ["-c", legacy], { cwd: repo, env, encoding: "utf8" });
      assert.notEqual(legacyRun.status, 0, "the fixture must reproduce the original race");
      assert.match(legacyRun.stderr, /No such file or directory/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
