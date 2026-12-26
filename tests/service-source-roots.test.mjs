import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '..');
const file = JSON.parse(readFileSync(resolve(repo, 'ops/service-build-roots.json'), 'utf8'));

test('exactly all five Product Coolify resources have distinct UUID routes', () => {
  assert.equal(file.schema_version, 1);
  assert.equal(file.source_repository, 'jtrtdhrst/zar-i-szlif');
  assert.equal(file.resources.length, 5);
  assert.equal(new Set(file.resources.map(x => x.id)).size, 5);
  assert.equal(new Set(file.resources.map(x => x.uuid)).size, 5);
});

test('all source roots are isolated, non-root and typed', () => {
  for (const resource of file.resources) {
    assert.match(resource.uuid, /^[a-z0-9]{24}$/);
    assert.ok(resource.source_root && resource.source_root !== '/' && resource.source_root !== '.');
    assert.ok(!resource.source_root.includes('..'));
    assert.ok(existsSync(resolve(repo, resource.source_root)), resource.source_root);
    assert.ok(resource.build_dockerfile.startsWith(resource.source_root + '/'));
    if (resource.source_build_ready) {
      assert.ok(existsSync(resolve(repo, resource.build_dockerfile)));
    } else {
      assert.ok(resource.reason.length > 30);
    }
  }
});

test('Product MCP host Dockerfile copies no external source', () => {
  const dockerfile = readFileSync(resolve(repo, 'mcp/product-host/Dockerfile'), 'utf8');
  assert.doesNotMatch(dockerfile, /^\s*(?:COPY|ADD)\s+.*\.\.\//m);
  assert.ok(dockerfile.split('\n').filter(line => line.startsWith('COPY ')).every(line => !line.includes('scripts/') && !line.includes('ops/') && !line.includes('../')));
});

test('web and its canary use one panel context with explicitly named shared sources', () => {
  const roots = file.resources.filter(x => x.source_build_ready).map(x => x.source_root);
  assert.deepEqual(new Set(roots), new Set(['panel','mcp/product-host','ops/mascot-worker']));
  for (const id of ['zar-i-szlif-web','zar-i-szlif-image-canary']) {
    const route = file.resources.find(x => x.id === id);
    assert.equal(route.source_build_ready, true);
    assert.deepEqual(route.named_build_contexts, {registry:'registry', config:'ops/coolify'});
  }
  const dockerfile = readFileSync(resolve(repo, 'panel/Dockerfile'), 'utf8');
  assert.match(dockerfile,/COPY --from=registry \/ \/workspace\/registry\//);
  assert.match(dockerfile,/COPY --from=config \/nginx.conf/);
  assert.doesNotMatch(dockerfile, /^\s*(?:COPY|ADD)\s+.*\.\.\//m);
});

test('Mascot Worker owns its entire runtime source tree', () => {
  const mascot = file.resources.find(x => x.id === 'zar-i-szlif-mascot-worker');
  assert.equal(mascot.source_build_ready, true);
  const dockerfile = readFileSync(resolve(repo, mascot.build_dockerfile), 'utf8');
  const copies = dockerfile.split('\n').filter(line => line.startsWith('COPY '));
  assert.ok(copies.every(line => !line.includes('scripts/') && !line.includes('ops/') && !line.includes('../')));
  for (const name of ['mascot-factory.mjs', 'mascot-factory-service.mjs', 'reference-pins.json']) {
    assert.ok(existsSync(resolve(repo, mascot.source_root, name)));
  }
  const original = readFileSync(resolve(repo, 'scripts/mascot-factory-service.mjs'), 'utf8');
  assert.match(original, /re-export|Backward-compatible/);
});

// Git-backed Product Web currently deploys main; ci-approved is a historical ref.
// The public release manifest must never claim an unverified source branch.
test('release manifest identifies the canonical repository without fabricating a branch', () => {
  const script = readFileSync(resolve(repo, 'ops/coolify/40-release-provenance.sh'), 'utf8');
  assert.match(script, /SOURCE_COMMIT/);
  assert.match(script, /\"source\":\"jtrtdhrst\/zar-i-szlif\"/);
  assert.doesNotMatch(script, /\"source\":\"zar-i-szlif\/main\"/);
});

// Product CI runs only after reviewed main merge. Its real container-readback
// contract must agree with the Docker entrypoint, without hardcoding a branch.
test('trusted main release CI verifies the same canonical source as the image', () => {
  const workflow = readFileSync(resolve(repo, '.github/workflows/product-ci.yml'), 'utf8');
  const entrypoint = readFileSync(resolve(repo, 'ops/coolify/40-release-provenance.sh'), 'utf8');
  assert.ok(workflow.includes('x["source"]=="jtrtdhrst/zar-i-szlif"'));
  assert.ok(entrypoint.includes('"source":"jtrtdhrst/zar-i-szlif"'));
  assert.ok(!workflow.includes('x["source"]=="zar-i-szlif/main"'));
});


test('Product CI builds the exact Git-backed Coolify Web source lane', () => {
  const workflow = readFileSync(resolve(repo, '.github/workflows/product-ci.yml'), 'utf8');
  assert.match(workflow, /test "\$\{GITHUB_REPOSITORY\}" = 'jtrtdhrst\/zar-i-szlif'/);
  assert.match(workflow, /docker build --file ops\/coolify\/Dockerfile[\s\S]*?--tag "\$CI_VERIFIED_TAG" \./);
  assert.match(workflow, /docker build --file ops\/coolify\/Dockerfile\.ci --tag "\$CI_VALIDATION_TAG" ops\/coolify/);
  assert.match(workflow, /ops\/mascot-worker\/\*\*/);
  assert.match(workflow, /ops\/service-build-roots\.json/);
});

test('source-owned OCI lanes verify the published SHA and digest', () => {
  // Mascot retains the docker CLI-based immutable digest flow. Product Web's
  // duplicate GHCR publication was retired by ZARI-555: Coolify builds the Web
  // image from Git, and no active or rollback consumer reads that registry tag.
  const jobs = [
    ['product-mascot-owned-image.yml', 'ops/mascot-worker']
  ];
  for (const [file, root] of jobs) {
    const workflow = readFileSync(resolve(repo, '.github/workflows', file), 'utf8');
    assert.ok(workflow.includes('docker manifest inspect "$ref"'), file);
    assert.ok(workflow.includes('org.opencontainers.image.revision'), file);
    assert.ok(workflow.includes('Missing immutable registry digest'), file);
    assert.ok(workflow.includes(root), file);
    assert.doesNotMatch(workflow, /docker build[^\n]*\s\.(?:\s|$)/m);
  }

  // Product MCP uses only the canonical Buildx publisher. PRs verify source,
  // image and auth negatives; publication is an explicit trusted-main dispatch.
  assert.equal(existsSync(resolve(repo, '.github/workflows/product-host-owned-image.yml')), false);
  const host = readFileSync(resolve(repo, '.github/workflows/product-host-oci.yml'), 'utf8');
  for (const required of [
    'mcp/product-host/Dockerfile',
    'docker/build-push-action@v6',
    "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'",
    'push: true',
    'org.opencontainers.image.revision=${{ github.event.inputs.source_sha || github.sha }}',
    'DIGEST: ${{ steps.image.outputs.digest }}',
    '[[ "$DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]]',
    'git merge-base --is-ancestor "$EXPECTED_SHA" origin/main',
    'docker buildx imagetools inspect "$IMAGE"',
    'Positive health and negative unauthorized MCP E2E inside isolated container',
    'unauth.status!==401',
    'get.status!==405'
  ]) {
    assert.ok(host.includes(required), 'canonical Product MCP contract missing: ' + required);
  }
  assert.doesNotMatch(host, /^  push:/m, 'main pushes must not publish automatically');
  assert.doesNotMatch(host, /docker build[^\n]*\s\.(?:\s|$)/m);
  assert.doesNotMatch(host, /ghcr\.io\/jtrtdhrst\/product-mcp-host:/);
});

test('Mascot isolated smoke is resource bounded, verifies readiness and never renders', () => {
  const workflow = readFileSync(resolve(repo, '.github/workflows/product-mascot-owned-image.yml'), 'utf8');
  assert.match(workflow, /--memory 384m --memory-swap 384m/);
  assert.match(workflow, /readyz/);
  assert.match(workflow, /readiness\.status!==503/);
  assert.doesNotMatch(workflow, /\/prompt/);
});


test('offline full-repository validation keeps npm cache inside disposable volume', () => {
  const image = readFileSync(resolve(repo, 'ops/coolify/Dockerfile.ci'), 'utf8');
  const workflow = readFileSync(resolve(repo, '.github/workflows/product-ci.yml'), 'utf8');
  assert.match(image, /NPM_CONFIG_CACHE=\/workspace\/\.npm-cache/);
  assert.match(workflow, /--mount "type=volume,src=\$volume,dst=\/workspace"/);
  assert.match(workflow, /--env npm_config_offline=true/);
  assert.doesNotMatch(workflow, /docker build[^\n]*\s\.(?:\s|$)/m);
});


test('redundant Web OCI publication is retired and its unique smoke check stays in Product CI', () => {
  assert.equal(existsSync(resolve(repo, '.github/workflows/product-web-owned-image.yml')), false);
  const productCi = readFileSync(resolve(repo, '.github/workflows/product-ci.yml'), 'utf8');
  assert.match(productCi, /http:\/\/127\.0\.0\.1\/healthz/);
  assert.match(productCi, /--file ops\/coolify\/Dockerfile/);
  const panelBuild = readFileSync(resolve(repo, '.github/workflows/product-build-root-verification.yml'), 'utf8');
  assert.match(panelBuild, /--file panel\/Dockerfile[\s\S]*panel/);
  const manifest = JSON.parse(readFileSync(resolve(repo, 'ops/coolify/product-web-watch-paths.json'), 'utf8'));
  assert.ok(!manifest.watch_paths.includes('.github/workflows/product-web-owned-image.yml'));
});

test('build-root verification proves both the owned web Dockerfile and the actual Coolify web Dockerfile', () => {
  const workflow = readFileSync(resolve(repo, '.github/workflows/product-build-root-verification.yml'), 'utf8');
  assert.match(workflow, /docker build --pull[\s\S]*--file panel\/Dockerfile[\s\S]*panel/);
  assert.match(workflow, /Build actual Coolify Web Dockerfile \(repo-root context\) for release-path parity/);
  assert.match(workflow, /docker build --pull[\s\S]*--file ops\/coolify\/Dockerfile[\s\S]*--tag product-web-coolify-root-verify/);
  // The Coolify-context build must use repository root context (.), not panel.
  assert.match(workflow, /--file ops\/coolify\/Dockerfile[\s\S]*\n\s+\./);
});
