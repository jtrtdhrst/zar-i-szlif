import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '..');
const workflow = readFileSync(resolve(repo, '.github/workflows/product-build-root-verification.yml'), 'utf8');
const documentation = readFileSync(resolve(repo, '.github/product-build-root-verification/README.md'), 'utf8');
const buildRoots = JSON.parse(readFileSync(resolve(repo, 'ops/service-build-roots.json'), 'utf8'));

const watchedPaths = workflow
  .split('\n')
  .filter(line => /^\s+- ['"]/.test(line))
  .map(line => line.trim().replace(/^[- ]+/, '').replace(/^['"]|['"]$/g, ''));

test('PR build matrix covers all five Product resources through the three owned roots', () => {
  assert.equal(buildRoots.resources.length, 5);
  const roots = new Set(buildRoots.resources.map(resource => resource.source_root));
  assert.deepEqual(roots, new Set(['app/web', 'ops/mascot-worker', 'mcp/product-host']));
  for (const pattern of ['app/web/**', 'ops/mascot-worker/**', 'mcp/product-host/**']) {
    assert.ok(watchedPaths.includes(pattern), `missing source-root trigger: ${pattern}`);
  }
  for (const resource of buildRoots.resources) {
    assert.equal(resource.source_build_ready, true, resource.uuid);
  }
});

test('build verification PR selector covers shared inputs and relevant contracts', () => {
  for (const pattern of [
    'registry/**',
    'ops/coolify/**',
    'ops/service-build-roots.json',
    'scripts/mascot-factory.mjs',
    'scripts/mascot-factory-service.mjs',
    'tests/service-source-roots.test.mjs',
    'tests/product-build-root-verification*.test.mjs',
    '.github/workflows/product-build-root-verification.yml',
    '.github/product-build-root-verification/**'
  ]) {
    assert.ok(watchedPaths.includes(pattern), `missing positive build input: ${pattern}`);
  }
});

test('unrelated paths do not trigger this build matrix', () => {
  for (const unrelated of [
    'docs/**',
    'app/cloudflare-worker/**',
    '.github/coo-release/**',
    'ops/mascot-worker-old/**',
    'registry/kompas/**'
  ]) {
    assert.ok(!watchedPaths.includes(unrelated), `unexpected negative path selector: ${unrelated}`);
  }
});

test('every selected PR executes all three exact owned Docker contexts without publishing', () => {
  for (const line of [
    '--build-context registry=./registry',
    '--build-context config=./ops/coolify',
    '--file app/web/Dockerfile',
    'app/web',
    '--file ops/mascot-worker/Dockerfile',
    'ops/mascot-worker',
    '--file mcp/product-host/Dockerfile',
    'mcp/product-host'
  ]) {
    assert.ok(workflow.includes(line), `missing clean source build argument: ${line}`);
  }
  assert.match(workflow, /permissions:\n  contents: read/);
  assert.doesNotMatch(workflow, /pull_request_target|packages:\s*write|docker\s+push|ghcr\.io|secrets\./i);
  assert.match(documentation, /not production authorization/i);
  assert.match(documentation, /do not document named BuildKit contexts/i);
  assert.match(documentation, /need COO readback/i);
});
