import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { matchesGlob, resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '../..');
const workflow = readFileSync(resolve(repo, '.github/workflows/product-build-root-verification.yml'), 'utf8');
const buildRoots = JSON.parse(readFileSync(resolve(repo, 'ops/service-build-roots.json'), 'utf8'));

const watchedPaths = workflow
  .split('\n')
  .filter(line => /^\s+- ['"]/.test(line))
  .map(line => line.trim().replace(/^[- ]+/, '').replace(/^['"]|['"]$/g, ''));
const isBuildSelected = path => watchedPaths.some(pattern => matchesGlob(path, pattern));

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

test('build verification selector covers shared inputs and relevant contracts', () => {
  for (const pattern of [
    'ops/coolify/**',
    'ops/service-build-roots.json',
    'scripts/mascot-factory.mjs',
    'scripts/mascot-factory-service.mjs',
    'tests/service-source-roots.test.mjs',
    'tests/mascot-factory.test.mjs',
    'tests/mascot-factory-service.test.mjs',
    '.github/product-build-root-verification/**',
    '.github/workflows/product-build-root-verification.yml'
  ]) {
    assert.ok(watchedPaths.includes(pattern), `missing positive build input: ${pattern}`);
  }
});

test('actual GitHub-style path globs select nested build inputs and reject unrelated paths', () => {
  for (const changedPath of [
    'app/web/src/static-app-v2.js',
    'registry/kompas/ui/kompas-button.js',
    'registry/kompas/components/brand-header.js',
    'registry/kompas/blocks/stage-checklist.js',
    'registry/kompas/shells/app-shell.js',
    'ops/mascot-worker/src/server.mjs',
    'mcp/product-host/Dockerfile',
    '.github/product-build-root-verification/selection.test.mjs'
  ]) {
    assert.equal(isBuildSelected(changedPath), true, `expected build selection for ${changedPath}`);
  }
  for (const unrelatedPath of [
    'registry/kompas/blocks/site-header.js',
    'registry/kompas/blocks/stage-checklist.stories.js',
    '.github/coo-release/grant-verifier.mjs',
    'app/cloudflare-worker/src/index.js',
    'docs/README.md',
    'tests/other-unrelated.test.mjs'
  ]) {
    assert.equal(isBuildSelected(unrelatedPath), false, `unexpected build selection for ${unrelatedPath}`);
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
  assert.match(workflow, /ops\/coolify\/Dockerfile/);
  assert.match(workflow, /ci-approved/);
  assert.match(workflow, /native named-context support is unverified/i);
  assert.match(workflow, /COO readback is required/i);
});
